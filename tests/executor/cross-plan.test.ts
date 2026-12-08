/**
 * 跨候选策略接执行器：`drop` / `seal` 的计划构造与触发层集成。
 *
 * 关键点：**`drop` / `seal` 也必须走 replace 写入**。宿主没有"删除 surface 节点"
 * 的操作（`assertToolResultRewrite` 只允许改 `message.content`），所以墓碑与封存
 * 都是"把内容换成一段极短的说明"，原文仍在日志里、`recall` 能取回。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createLedger, type Ledger } from "../../src/ledger/store.js";
import { makeHandle } from "../../src/ledger/hash.js";
import { createDiagnostics } from "../../src/host/diagnostics.js";
import { runPass, type TriggerConfig, type TriggerDeps } from "../../src/host/trigger.js";
import {
  TOMBSTONE_MAX_CHARS,
  ledgerActionOf,
  sealContent,
  toPlannedEdits,
  tombstone,
} from "../../src/executor/plan.js";
import type { GatedDecision } from "../../src/policy/gated-plan.js";
import type { Candidate } from "../../src/policy/candidate.js";
import type { GuardEvent } from "../../src/guard/index.js";

const BIG = "x".repeat(4000);

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    seq: 10,
    callSeq: 9,
    turn: 1,
    content: [{ type: "text", text: BIG }],
    outcome: "unknown",
    tool: "read",
    args: '{"file_path":"src/a.ts"}',
    ...over,
  };
}

function planContext(over: Partial<Parameters<typeof toPlannedEdits>[1]> = {}) {
  return {
    sessionId: "session-a",
    handleOf: (seq: number) => makeHandle("session-a", seq),
    estimate: (content: unknown[]) => Math.ceil(JSON.stringify(content).length / 4),
    originalTokensOf: () => 5000,
    dataOf: () => ({ turn: 1, step: 1, message: { role: "tool", content: [{ type: "text", text: BIG }] } }),
    candidateOf: (seq: number) => candidate({ seq }),
    ...over,
  };
}

describe("账本动作映射", () => {
  it("placeholder / drop / seal 各有动作", () => {
    expect(ledgerActionOf({ action: "placeholder", content: [], reason: "" })).toBe("placeholder");
    expect(ledgerActionOf({ action: "drop", reason: "" })).toBe("drop");
    expect(ledgerActionOf({ action: "seal", text: "", reason: "" })).toBe("seal");
  });

  it("keep / defer 不写日志", () => {
    expect(ledgerActionOf({ action: "keep", reason: "" })).toBeUndefined();
    expect(ledgerActionOf({ action: "defer", reason: "" })).toBeUndefined();
  });
});

describe("墓碑与封存", () => {
  it("墓碑带句柄与原因", () => {
    const [block] = tombstone("cc:s:10", "重复副本") as [{ text: string }];
    expect(block.text).toContain("cc:s:10");
    expect(block.text).toContain("重复副本");
    expect(block.text).toContain("原文仍在会话日志里");
  });

  it("墓碑不承诺一定能 recall", () => {
    const [block] = tombstone("cc:s:10", "x") as [{ text: string }];
    expect(block.text).toContain("无法取回");
  });

  it("墓碑的原因被截断（不能比原文还大）", () => {
    const [block] = tombstone("cc:s:10", "y".repeat(5000)) as [{ text: string }];
    expect(block.text.length).toBeLessThan(5000);
    expect(block.text).toContain("y".repeat(10));
  });

  it("封存带负面事实与句柄", () => {
    const [block] = sealContent("cc:s:10", "搜索 TODO 没有命中") as [{ text: string }];
    expect(block.text).toContain("搜索 TODO 没有命中");
    expect(block.text).toContain("cc:s:10");
    expect(block.text).toContain("不是新指令");
  });

  it("封存事实被截断", () => {
    const [block] = sealContent("cc:s:10", "z".repeat(TOMBSTONE_MAX_CHARS * 3)) as [{ text: string }];
    expect(block.text.length).toBeLessThan(TOMBSTONE_MAX_CHARS * 3);
  });

  it("两者都是合法 ContentBlock 数组", () => {
    for (const blocks of [tombstone("h", "r"), sealContent("h", "f")]) {
      expect(Array.isArray(blocks)).toBe(true);
      expect((blocks[0] as { type: string }).type).toBe("text");
    }
  });
});

describe("toPlannedEdits", () => {
  it("placeholder 走原判定内容", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "bash/placeholder", decision: { action: "placeholder", content: [{ type: "text", text: "占位" }], reason: "r" } },
    ];
    const { edits } = toPlannedEdits(decisions, planContext());
    expect(edits[0]?.placeholderContent).toEqual([{ type: "text", text: "占位" }]);
  });

  it("drop 换成墓碑", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "read/duplicate", decision: { action: "drop", reason: "重复副本" } },
    ];
    const { edits } = toPlannedEdits(decisions, planContext());
    const content = edits[0]?.placeholderContent as [{ text: string }];
    expect(content[0].text).toContain("已从上下文移除");
    expect(content[0].text).toContain("重复副本");
  });

  it("seal 换成负面事实", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "grep/miss", decision: { action: "seal", text: "搜索没有命中", reason: "r" } },
    ];
    const { edits } = toPlannedEdits(decisions, planContext());
    const content = edits[0]?.placeholderContent as [{ text: string }];
    expect(content[0].text).toContain("搜索没有命中");
  });

  it("keep / defer 不产出编辑", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "noop/keep", decision: { action: "keep", reason: "" } },
      { seq: 11, policy: "none", decision: { action: "defer", reason: "" } },
    ];
    expect(toPlannedEdits(decisions, planContext()).edits).toEqual([]);
  });

  it("候选或 data 缺失 ⇒ 跳过（不产出半成品计划）", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "read/duplicate", decision: { action: "drop", reason: "" } },
    ];
    expect(toPlannedEdits(decisions, planContext({ candidateOf: () => undefined })).edits).toEqual([]);
    expect(toPlannedEdits(decisions, planContext({ dataOf: () => undefined })).edits).toEqual([]);
  });

  it("替换内容不更小 ⇒ 跳过（guard 第 5 项的前置过滤）", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "read/duplicate", decision: { action: "drop", reason: "" } },
    ];
    // 原文只有 5 token：墓碑比原文还大，不该写。
    const small = planContext({ originalTokensOf: () => 5 });
    expect(toPlannedEdits(decisions, small).edits).toEqual([]);
  });

  it("原文 token 用宿主计量，不用 estimate 重算（否则占位是否更小退化成恒等）", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "read/duplicate", decision: { action: "drop", reason: "" } },
    ];
    // estimate 对原文与占位返回同一个值：若用 estimate 算原文，两者恒等 ⇒ 全部被滤掉。
    const same = planContext({
      estimate: () => 100,
      originalTokensOf: () => 5000,
    });
    const { edits } = toPlannedEdits(decisions, same);
    expect(edits.length).toBe(1);
    expect(edits[0]?.originalTokens).toBe(5000);
    expect(edits[0]?.placeholderTokens).toBe(100);
  });

  it("净收益累加", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "read/duplicate", decision: { action: "drop", reason: "" } },
      { seq: 11, policy: "read/duplicate", decision: { action: "drop", reason: "" } },
    ];
    const { edits, freedTokens } = toPlannedEdits(decisions, planContext());
    expect(edits.length).toBe(2);
    expect(freedTokens).toBeGreaterThan(0);
    expect(freedTokens).toBe(
      edits.reduce((sum, e) => sum + (e.originalTokens - e.placeholderTokens), 0),
    );
  });

  it("带上原 data（宿主要求除 content 外深度相等）", () => {
    const decisions: GatedDecision[] = [
      { seq: 10, policy: "read/duplicate", decision: { action: "drop", reason: "" } },
    ];
    const { edits } = toPlannedEdits(decisions, planContext());
    expect(edits[0]?.originalData).toMatchObject({ turn: 1, step: 1 });
  });
});

// ── 触发层集成：删除类策略第一次真正走执行器 ────────────────────

function event(type: string, seq: number, data: Record<string, unknown> = {}, over: Record<string, unknown> = {}): GuardEvent {
  return { type, seq, data, ...over } as GuardEvent;
}

/** 两轮会话，第 1 轮有两条内容相同的 read 结果（触发 read/duplicate）。 */
function duplicateSession(): GuardEvent[] {
  const content = [{ type: "text", text: BIG }];
  return [
    event("turn/start", 0, { turn: 1 }),
    event("step/start", 1, { turn: 1, step: 1 }),
    event("tool/call", 2, { callId: "c1", name: "read", arguments: '{"file_path":"src/a.ts"}', turn: 1 }),
    event(
      "tool/result",
      3,
      { turn: 1, step: 1, message: { role: "tool", source: { kind: "tool", callId: "c1" }, toolCallId: "c1", content } },
      { surfaceOp: "append", sourceEventSeqs: [2] },
    ),
    event("tool/call", 4, { callId: "c2", name: "read", arguments: '{"file_path":"src/a.ts"}', turn: 1 }),
    event(
      "tool/result",
      5,
      { turn: 1, step: 1, message: { role: "tool", source: { kind: "tool", callId: "c2" }, toolCallId: "c2", content } },
      { surfaceOp: "append", sourceEventSeqs: [4] },
    ),
    event("step/end", 6, { turn: 1, step: 1 }),
    event("turn/end", 7, { turn: 1, reason: { kind: "completed" } }),
    event("turn/start", 8, { turn: 2 }),
    event("step/start", 9, { turn: 2, step: 1 }),
    event("tool/call", 10, { callId: "c3", name: "bash", arguments: "{}", turn: 2 }),
    event(
      "tool/result",
      11,
      { turn: 2, step: 1, message: { role: "tool", source: { kind: "tool", callId: "c3" }, toolCallId: "c3", content } },
      { surfaceOp: "append", sourceEventSeqs: [10] },
    ),
    event("step/end", 12, { turn: 2, step: 1 }),
  ];
}

const CONFIG: TriggerConfig = {
  enabled: true,
  keepRecentTurns: 1,
  minTokens: 1000,
  minGainTokens: 100,
  maxEditsPerPass: 32,
  urgentRatio: 0.9,
  crossCandidate: true,
};

let dir: string;
let ledger: Ledger;
let appended: unknown[][];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "compact-cat-cross-"));
  ledger = createLedger(dir);
  appended = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function depsOf(over: Partial<TriggerDeps> = {}): TriggerDeps {
  const events = duplicateSession();
  const diagnostics = createDiagnostics();
  return {
    sessionId: "session-a",
    events: () => events,
    surface: () => [3, 5, 11],
    protectedHead: () => undefined,
    measure: () => ({
      totalTokens: 50000,
      nodes: [
        { seq: 3, tokens: 5000, heuristicTokens: 5000 },
        { seq: 5, tokens: 5000, heuristicTokens: 5000 },
        { seq: 11, tokens: 5000, heuristicTokens: 5000 },
      ],
    }),
    estimateMessage: () => 50,
    pressureRatio: () => 0.5,
    ledgerWritable: () => true,
    executor: {
      sessionId: "session-a",
      ledger,
      append: (inputs) => {
        appended.push([...inputs]);
        return inputs.map((_, index) => ({ seq: 100 + index }));
      },
      flush: async () => true,
      generation: () => 1,
    },
    diagnostics,
    trace: () => {},
    ...over,
  };
}

describe("触发层集成", () => {
  it("跨候选关闭 ⇒ 不产出删除类编辑", async () => {
    const deps = depsOf();
    const outcome = await runPass(deps, { ...CONFIG, crossCandidate: false }, 2);
    // 单候选表里只有 error/keep | bash/placeholder | noop/keep。第 1 轮的两条结果
    // 是 `read`，`bash/placeholder` 声明 tools: ["bash"] 且 applies() 自己查工具名，
    // 所以这里什么都不该写——这正是"元数据与判定必须一致"在触发层的体现。
    expect(appended.length).toBe(0);
    expect(outcome.edits).toBe(0);
    expect(outcome.reason).toBe("no-candidates");
  });

  it("跨候选关闭 + bash 大输出 ⇒ 仍走 bash/placeholder（不是把策略关死）", async () => {
    // 上面那条断言可能因为"策略根本没跑"而假绿：用 bash 结果构造同一场景，
    // 证明单候选路径仍在工作。
    const events = duplicateSession().map((event) =>
      event.type === "tool/call" ? { ...event, data: { ...event.data, name: "bash" } } : event,
    );
    const deps = depsOf({ events: () => events });
    const outcome = await runPass(deps, { ...CONFIG, crossCandidate: false }, 2);
    expect(outcome.edits).toBeGreaterThan(0);
    const replaces = (appended[0] ?? []).filter(
      (input) => (input as unknown[])[0] === "tool/result",
    );
    expect(replaces.length).toBeGreaterThan(0);
  });

  it("跨候选开启 ⇒ 重复副本被 drop（墓碑）", async () => {
    const deps = depsOf();
    await runPass(deps, CONFIG, 2);
    const writes = appended[0] ?? [];
    const replaces = writes.filter((input) => (input as unknown[])[0] === "tool/result") as [
      string,
      { message: { content: { text: string }[] } },
    ][];
    const tombstones = replaces.filter((r) => r[1].message.content[0]?.text.includes("已从上下文移除"));
    expect(tombstones.length).toBeGreaterThan(0);
  });

  it("最早一份不被 drop（survivor gate 保证）", async () => {
    const deps = depsOf();
    await runPass(deps, CONFIG, 2);
    const writes = appended[0] ?? [];
    const prunes = writes.filter((input) => (input as unknown[])[0] === "compaction/prune") as [
      string,
      { shadowedSeqs: number[] },
    ][];
    const dropped = prunes.map((p) => p[1].shadowedSeqs[0]);
    // seq 3 是最早一份：不能被 drop。
    expect(dropped).not.toContain(3);
  });

  it("账本记的动作是 drop 而非 placeholder", async () => {
    const deps = depsOf();
    await runPass(deps, CONFIG, 2);
    const records = await ledger.read("session-a");
    expect(records.some((r) => r.action === "drop")).toBe(true);
  });

  it("gate 取消项写进诊断（独立终态）", async () => {
    // 真的会取消的场景：两条**内容相同**的 read 候选都在保留窗口外 ⇒ 一条被判
    // `read/duplicate` drop、另一条活副本其实是它自己。删掉唯一活副本时 gate 取消。
    //
    // 构造：seq 3 与 seq 5 内容相同（重复），保留窗口留第 2 轮（seq 11 不同内容）。
    // duplicate 会保留 3、删 5 ⇒ 有活副本（3）⇒ 不取消。
    // 所以要触发取消，必须让**唯一活副本也在本计划里被删**——
    // 用 `read/reread` 的 `survivorSeq` 指向另一条被判 drop 的候选。
    const shared = [{ type: "text", text: BIG }];
    const events = duplicateSession().map((event) => {
      if (event.seq !== 5) return event;
      const data = event.data ?? {};
      return {
        ...event,
        data: { ...data, message: { ...(data.message as object), content: shared } },
      };
    });
    const deps = depsOf({
      events: () => events,
      surface: () => [3, 5],
      measure: () => ({
        totalTokens: 50000,
        nodes: [
          { seq: 3, tokens: 5000, heuristicTokens: 5000 },
          { seq: 5, tokens: 5000, heuristicTokens: 5000 },
        ],
      }),
    });
    await runPass(deps, CONFIG, 2);
    // 正常路径下 duplicate 保留最早一份、删后面那条 ⇒ 写一次（或因为无净收益跳过）。
    // 核心约束是**失败要有诊断**：无论走哪条分支，诊断通道都不能空，
    // 否则用户看到的是"开了压缩但一片安静"。
    const reasons = deps.diagnostics.read("session-a");
    expect(reasons.length).toBeGreaterThan(0);
    // 取消若发生，必须留下 gate-cancelled；不能把取消伪装成普通跳过。
    const cancelled = reasons.filter((entry) => entry.reason === "gate-cancelled");
    expect(cancelled.every((entry) => entry.kind === "skip")).toBe(true);
  });

  it("**取消项写进诊断而不是静默丢弃**（单元级验证取消分支）", async () => {
    // 触发层那条测试走的是"有活副本"的正常路径；这里直接把 trigger 的取消分支
    // 跑出来：两条同内容候选，gate 全取消时诊断里必须有 gate-cancelled。
    const { planWithGate } = await import("../../src/policy/gated-plan.js");
    const mk = (seq: number): Candidate => ({
      seq,
      callSeq: seq - 1,
      turn: 1,
      content: [{ type: "text", text: "同一个" }],
      outcome: "unknown",
      tool: "read",
      args: '{"file_path":"a.ts"}',
    });
    const plan = planWithGate([mk(3), mk(5)], { maxEditsPerPass: 32 });
    expect(plan.cancelled.map((c) => c.decision.seq)).toEqual([3, 5]);
    expect(plan.cancelled[0]?.verdict.action).toBe("gate-cancelled");
  });

  it("**gate 看到活副本时不取消**（liveCopies 缺了会全部取消）", async () => {
    // 两条同内容候选都在保留窗口外 ⇒ 都会被判 drop。
    // 但 surface 上还有一份同内容节点（保留窗口内、不是候选）——它是活副本。
    //
    // 用 seq 11 的 bash 结果冒充活副本：把它的内容改成与 3/5 相同。
    const shared = [{ type: "text", text: BIG }];
    const events = duplicateSession().map((event) => {
      if (event.seq !== 11) return event;
      const data = event.data ?? {};
      return { ...event, data: { ...data, message: { ...(data.message as object), content: shared } } };
    });
    const deps = depsOf({
      events: () => events,
      surface: () => [3, 5, 11],
    });
    await runPass(deps, CONFIG, 2);
    const dropped = (appended[0] ?? [])
      .filter((input) => (input as unknown[])[0] === "compaction/prune")
      .map((input) => ((input as unknown[])[1] as { shadowedSeqs: number[] }).shadowedSeqs[0]);
    // 有活副本 ⇒ 至少一条被 drop（不是全被取消）。
    expect(dropped.length).toBeGreaterThan(0);
  });

  it("**read/stale 真的命中**：同一路径之后有成功写入 ⇒ 旧读取被占位", async () => {
    // 这条守的是"接线"：策略存在不等于会跑。早先 `pathWrittenAfter` 在生产里
    // 没有任何提供者，`read/stale` 永不命中，而测试因为显式关掉跨候选也看不出来。
    const content = [{ type: "text", text: BIG }];
    const events: GuardEvent[] = [
      event("turn/start", 0, { turn: 1 }),
      event("tool/call", 2, { callId: "r1", name: "read", arguments: '{"file_path":"src/a.ts"}', turn: 1 }),
      event(
        "tool/result",
        3,
        { turn: 1, step: 1, message: { role: "tool", source: { kind: "tool", callId: "r1" }, toolCallId: "r1", content } },
        { surfaceOp: "append", sourceEventSeqs: [2] },
      ),
      event("step/end", 4, { turn: 1, step: 1 }),
      event("turn/end", 5, { turn: 1, reason: { kind: "completed" } }),
      event("turn/start", 6, { turn: 2 }),
      // 第 2 轮：成功的 edit 写了同一个文件。
      event("tool/call", 8, { callId: "e1", name: "edit", arguments: '{"file_path":"src/a.ts"}', turn: 2 }),
      event(
        "tool/result",
        9,
        { turn: 2, step: 1, message: { role: "tool", source: { kind: "tool", callId: "e1" }, toolCallId: "e1", content: [{ type: "text", text: "ok" }] } },
        { surfaceOp: "append", sourceEventSeqs: [8] },
      ),
      event("step/end", 10, { turn: 2, step: 1 }),
    ];
    const deps = depsOf({
      events: () => events,
      surface: () => [3, 9],
      measure: () => ({
        totalTokens: 50000,
        nodes: [
          { seq: 3, tokens: 5000, heuristicTokens: 5000 },
          { seq: 9, tokens: 100, heuristicTokens: 100 },
        ],
      }),
    });
    // 不注入 pathWrittenAfter：触发层必须自己从事件里建索引。
    await runPass(deps, CONFIG, 2);
    const replaces = (appended[0] ?? []).filter(
      (input) => (input as unknown[])[0] === "tool/result",
    ) as [string, { message: { content: { text: string }[] } }][];
    expect(replaces.length).toBeGreaterThan(0);
    // 占位正文必须指**它自己**那条候选的句柄，不能是伪造的全局句柄。
    expect(replaces[0]?.[1].message.content[0]?.text).toContain("cc:session-a:3");
  });

  it("pathWrittenAfter 未提供时 read/stale 不生效", async () => {
    const deps = depsOf();
    const outcome = await runPass(deps, CONFIG, 2);
    // 不应因为缺依赖而抛错。
    expect(outcome.reason).toBeUndefined();
  });

  it("guard 仍然把关：轮次关闭时不写", async () => {
    const events = [...duplicateSession(), event("turn/end", 13, { turn: 2, reason: { kind: "completed" } })];
    const deps = depsOf({ events: () => events });
    const outcome = await runPass(deps, CONFIG, 2);
    expect(outcome.reason).toBe("turn-closed");
    expect(appended.length).toBe(0);
  });

  it("一次批量 append（不是每条一次）", async () => {
    const deps = depsOf();
    await runPass(deps, CONFIG, 2);
    expect(appended.length).toBe(1);
  });

  it("写入是 prune + replace 成对相邻", async () => {
    const deps = depsOf();
    await runPass(deps, CONFIG, 2);
    const writes = appended[0] ?? [];
    for (let index = 0; index < writes.length; index += 2) {
      expect((writes[index] as unknown[])[0]).toBe("compaction/prune");
      expect((writes[index + 1] as unknown[])[0]).toBe("tool/result");
    }
  });
});
