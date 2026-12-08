/**
 * 触发层、per-session 诊断与配置键对齐。
 *
 * 触发层的宿主能力全部注入，所以这些测试脱离 DSH 运行；
 * 真实宿主行为（`turn-stopping` 派发链、flush 耗时）见 WORK_LOG 的 M3 实测记录。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createLedger, type Ledger } from "../../src/ledger/store.js";
import { createDiagnostics, SKIP_LABELS } from "../../src/host/diagnostics.js";
import { runPass, type TriggerConfig, type TriggerDeps } from "../../src/host/trigger.js";
import { PLUGIN_DEFAULTS, PLUGIN_KEYS } from "../../src/config/defaults.js";
import { pluginConfig } from "../../src/config/settings.js";
import { HOST_KEYS } from "../../src/config/host-keys.js";

const CONFIG: TriggerConfig = {
  enabled: true,
  keepRecentTurns: 1,
  minTokens: 1000,
  minGainTokens: 100,
  maxEditsPerPass: 32,
  urgentRatio: 0.9,
  crossCandidate: false,
};

function event(type: string, seq: number, data: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  return { type, seq, data, ...over } as never;
}

/** 两轮会话：第 1 轮的结果可压（保留窗口 = 1 只留第 2 轮）。 */
function session(): ReturnType<typeof event>[] {
  const big = "x".repeat(4000);
  return [
    event("turn/start", 0, { turn: 1 }),
    event("step/start", 1, { turn: 1, step: 1 }),
    event("tool/call", 2, { callId: "c1", name: "bash", arguments: "{}", turn: 1 }),
    event(
      "tool/result",
      3,
      {
        turn: 1,
        step: 1,
        message: {
          role: "tool",
          source: { kind: "tool", callId: "c1" },
          toolCallId: "c1",
          content: [{ type: "text", text: big }],
        },
      },
      { surfaceOp: "append", sourceEventSeqs: [2] },
    ),
    event("step/end", 4, { turn: 1, step: 1 }),
    event("turn/end", 5, { turn: 1, reason: { kind: "completed" } }),
    event("turn/start", 6, { turn: 2 }),
    event("step/start", 7, { turn: 2, step: 1 }),
    event("tool/call", 8, { callId: "c2", name: "bash", arguments: "{}", turn: 2 }),
    event(
      "tool/result",
      9,
      {
        turn: 2,
        step: 1,
        message: {
          role: "tool",
          source: { kind: "tool", callId: "c2" },
          toolCallId: "c2",
          content: [{ type: "text", text: big }],
        },
      },
      { surfaceOp: "append", sourceEventSeqs: [8] },
    ),
    event("step/end", 10, { turn: 2, step: 1 }),
    // 第 2 轮的 turn/end 还没写：轮次仍打开（turn-stopping 的位置）。
  ];
}

let dir: string;
let ledger: Ledger;
let appended: unknown[][];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "compact-cat-trigger-"));
  ledger = createLedger(dir);
  appended = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function depsOf(over: Partial<TriggerDeps> = {}): TriggerDeps {
  const events = session();
  const diagnostics = createDiagnostics();
  return {
    sessionId: "session-a",
    events: () => events,
    surface: () => [3, 9],
    protectedHead: () => undefined,
    // heuristicTokens 必须过占位门槛（PLACEHOLDER_MIN_TOKENS=2000），
    // 否则策略层判 noop/keep、候选一个都不产出。
    measure: () => ({
      totalTokens: 50000,
      nodes: [
        { seq: 3, tokens: 5000, heuristicTokens: 5000 },
        { seq: 9, tokens: 5000, heuristicTokens: 5000 },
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

describe("runPass 前置判定", () => {
  it("总开关关闭 ⇒ disabled，不写任何东西", async () => {
    const deps = depsOf();
    const outcome = await runPass(deps, { ...CONFIG, enabled: false }, 2);
    expect(outcome.reason).toBe("disabled");
    expect(appended.length).toBe(0);
  });

  it("会话已熔断 ⇒ breaker-tripped", async () => {
    const deps = depsOf();
    deps.diagnostics.disable("session-a", "breaker-tripped");
    expect((await runPass(deps, CONFIG, 2)).reason).toBe("breaker-tripped");
    expect(appended.length).toBe(0);
  });

  it("压力低于 minTokens ⇒ 跳过并记原因", async () => {
    const deps = depsOf({ measure: () => ({ totalTokens: 100, nodes: [] }) });
    const outcome = await runPass(deps, CONFIG, 2);
    expect(outcome.reason).toBe("below-min-tokens");
    expect(deps.diagnostics.read("session-a")[0]?.reason).toBe("below-min-tokens");
    expect(appended.length).toBe(0);
  });

  it("计量抛错 ⇒ error（不写：门禁依赖计量）", async () => {
    const deps = depsOf({
      measure: () => {
        throw new Error("tokenMeter 不可用");
      },
    });
    const outcome = await runPass(deps, CONFIG, 2);
    expect(outcome.reason).toBe("error");
    expect(deps.diagnostics.read("session-a")[0]?.kind).toBe("error");
    expect(appended.length).toBe(0);
  });

  it("读事件抛错 ⇒ error", async () => {
    const deps = depsOf({
      events: () => {
        throw new Error("会话已释放");
      },
    });
    expect((await runPass(deps, CONFIG, 2)).reason).toBe("error");
  });

  it("无候选 ⇒ no-candidates", async () => {
    // 保留窗口设成 2：两轮都在窗口内，没有可压的。
    const deps = depsOf();
    const outcome = await runPass(deps, { ...CONFIG, keepRecentTurns: 2 }, 2);
    expect(outcome.reason).toBe("no-candidates");
    expect(appended.length).toBe(0);
  });
});

describe("runPass 成功路径", () => {
  it("压掉保留窗口外的结果，一次批量 append", async () => {
    const deps = depsOf();
    const outcome = await runPass(deps, CONFIG, 2);
    expect(outcome.edits).toBe(1);
    expect(outcome.freedTokens).toBe(4950);
    expect(appended.length).toBe(1);
    expect(appended[0]?.length).toBe(2); // prune + replace
    expect(deps.diagnostics.read("session-a")[0]?.kind).toBe("pass");
  });

  it("账本里留下 applied 记录", async () => {
    const deps = depsOf();
    await runPass(deps, CONFIG, 2);
    const records = await ledger.read("session-a");
    expect(records.map((r) => r.state)).toEqual(["prepared", "applied"]);
    expect(records[0]?.targetSeq).toBe(3);
  });

  it("占位内容带句柄", async () => {
    const deps = depsOf();
    await runPass(deps, CONFIG, 2);
    const replace = appended[0]?.[1] as [string, { message: { content: { text: string }[] } }];
    expect(replace[1].message.content[0]?.text).toContain("cc:session-a:3");
  });
});

describe("runPass guard 拦截", () => {
  it("轮次已关闭 ⇒ turn-closed，不写", async () => {
    const events = [...session(), event("turn/end", 11, { turn: 2, reason: { kind: "completed" } })];
    const deps = depsOf({ events: () => events });
    const outcome = await runPass(deps, CONFIG, 2);
    expect(outcome.reason).toBe("turn-closed");
    expect(appended.length).toBe(0);
  });

  it("孤儿 compaction/start ⇒ host-compaction-open，不写", async () => {
    const events = [...session(), event("compaction/start", 11, { compactionId: "h", turn: null })];
    const deps = depsOf({ events: () => events });
    expect((await runPass(deps, CONFIG, 2)).reason).toBe("host-compaction-open");
    expect(appended.length).toBe(0);
  });

  it("净收益低于下限 ⇒ below-min-gain，不写", async () => {
    const deps = depsOf({ estimateMessage: () => 4990 });
    const outcome = await runPass(deps, CONFIG, 2);
    expect(outcome.reason).toBe("below-min-gain");
    expect(appended.length).toBe(0);
  });

  it("账本不可写 ⇒ ledger-refusing，transcript 不被触碰", async () => {
    const deps = depsOf({ ledgerWritable: () => false });
    const outcome = await runPass(deps, CONFIG, 2);
    expect(outcome.reason).toBe("ledger-refusing");
    expect(appended.length).toBe(0);
  });

  it("目标在受保护头 ⇒ guard-rejected", async () => {
    const deps = depsOf({ protectedHead: () => 3 });
    expect((await runPass(deps, CONFIG, 2)).reason).toBe("guard-rejected");
    expect(appended.length).toBe(0);
  });

  it("跳过原因写进诊断，带校验项编号", async () => {
    const deps = depsOf({ protectedHead: () => 3 });
    await runPass(deps, CONFIG, 2);
    const entry = deps.diagnostics.read("session-a")[0];
    expect(entry?.message).toContain("[3]");
  });
});

describe("runPass 单次上限", () => {
  /** `manyResults(5)` 产出的 5 条结果 seq。 */
  const fiveSeqs = (): number[] => [3, 6, 9, 12, 15];

  /** 一条轮次带 N 个可压的 bash 结果。 */
  function manyResults(count: number): ReturnType<typeof event>[] {
    const big = "x".repeat(4000);
    const events: ReturnType<typeof event>[] = [event("turn/start", 0, { turn: 1 })];
    for (let index = 0; index < count; index += 1) {
      const callSeq = 2 + index * 3;
      events.push(
        event("tool/call", callSeq, { callId: `c${index}`, name: "bash", arguments: "{}", turn: 1 }),
        event(
          "tool/result",
          callSeq + 1,
          {
            turn: 1,
            step: 1,
            message: {
              role: "tool",
              source: { kind: "tool", callId: `c${index}` },
              toolCallId: `c${index}`,
              content: [{ type: "text", text: big }],
            },
          },
          { surfaceOp: "append", sourceEventSeqs: [callSeq] },
        ),
      );
    }
    // 第 1 轮最后一条结果的 seq 是 2 + (count-1)*3 + 1 = 3*count；
    // 第 2 轮的 turn/end 故意不写（轮次仍打开，位于 turn-stopping）。
    const last = 3 * count;
    events.push(
      event("turn/end", last + 1, { turn: 1, reason: { kind: "completed" } }),
      event("turn/start", last + 2, { turn: 2 }),
      event("tool/call", last + 4, { callId: "cw", name: "bash", arguments: "{}", turn: 2 }),
      event(
        "tool/result",
        last + 5,
        {
          turn: 2,
          step: 1,
          message: {
            role: "tool",
            source: { kind: "tool", callId: "cw" },
            toolCallId: "cw",
            content: [{ type: "text", text: big }],
          },
        },
        { surfaceOp: "append", sourceEventSeqs: [last + 4] },
      ),
      event("step/end", last + 6, { turn: 2, step: 1 }),
    );
    return events;
  }

  it("**单候选路径也受 maxEditsPerPass 约束**：不能把 5 条全塞进一批让 guard 整批拒绝", async () => {
    // 早先只有跨候选路径截断；5 条候选 + maxEditsPerPass=2 时 guard 的第 10 项
    // 直接拒整批，于是这个会话的每一轮都 `guard-rejected`，连续两次后熔断。
    const events = manyResults(5);
    const deps = depsOf({
      events: () => events,
      surface: () => [...fiveSeqs(), 20],
      measure: () => ({
        totalTokens: 50000,
        nodes: [...fiveSeqs(), 20].map((seq) => ({ seq, tokens: 5000, heuristicTokens: 5000 })),
      }),
    });
    const outcome = await runPass(deps, { ...CONFIG, maxEditsPerPass: 2 }, 2);
    // 必须真的写出去（有上限而不是被拒）。
    expect(outcome.reason).toBeUndefined();
    expect(outcome.edits).toBe(2);
    expect(appended[0]?.length).toBe(4); // 2 × (prune + replace)
  });

  it("上限优先保留靠后的结果（尾部优先：越近越有用）", async () => {
    const events = manyResults(5);
    const deps = depsOf({
      events: () => events,
      surface: () => [...fiveSeqs(), 20],
      measure: () => ({
        totalTokens: 50000,
        nodes: [...fiveSeqs(), 20].map((seq) => ({ seq, tokens: 5000, heuristicTokens: 5000 })),
      }),
    });
    await runPass(deps, { ...CONFIG, maxEditsPerPass: 2 }, 2);
    const pruned = (appended[0] ?? [])
      .filter((input) => (input as unknown[])[0] === "compaction/prune")
      .map((input) => ((input as unknown[])[1] as { shadowedSeqs: number[] }).shadowedSeqs[0]);
    // 靠后的两条（12、15）优先。
    expect(pruned.sort((a, b) => (a as number) - (b as number))).toEqual([12, 15]);
  });

  it("maxEditsPerPass=0 ⇒ 什么都不写（不是写全量）", async () => {
    const events = manyResults(3);
    const deps = depsOf({
      events: () => events,
      surface: () => [3, 6, 9, 14],
      measure: () => ({
        totalTokens: 50000,
        nodes: [3, 6, 9, 14].map((seq) => ({ seq, tokens: 5000, heuristicTokens: 5000 })),
      }),
    });
    const outcome = await runPass(deps, { ...CONFIG, maxEditsPerPass: 0 }, 2);
    expect(outcome.edits).toBe(0);
    expect(appended.length).toBe(0);
  });
});

describe("per-session 诊断", () => {
  it("不同会话互不挤掉（进程级环形缓冲做不到）", () => {
    const diagnostics = createDiagnostics();
    for (let index = 0; index < 50; index += 1) diagnostics.skip("session-a", index, "disabled");
    diagnostics.skip("session-b", 1, "no-candidates");
    expect(diagnostics.read("session-a").length).toBeGreaterThan(0);
    expect(diagnostics.read("session-b").length).toBe(1);
  });

  it("单会话环形：超出上限丢最旧的", () => {
    const diagnostics = createDiagnostics();
    for (let index = 0; index < 60; index += 1) diagnostics.skip("s", index, "disabled");
    const entries = diagnostics.read("s");
    expect(entries.length).toBe(40);
    expect(entries[0]?.turn).toBe(20);
  });

  it("每个跳过原因都有中文说明", () => {
    for (const [reason, label] of Object.entries(SKIP_LABELS)) {
      expect(label.length, reason).toBeGreaterThan(0);
    }
  });

  it("停用状态可查、可清理", () => {
    const diagnostics = createDiagnostics();
    expect(diagnostics.disabled("s")).toBe(false);
    diagnostics.disable("s", "session-unknown");
    expect(diagnostics.disabled("s")).toBe(true);
    diagnostics.forget("s");
    expect(diagnostics.disabled("s")).toBe(false);
    expect(diagnostics.read("s")).toEqual([]);
  });

  it("会话数超上限时淘汰最久未写入的", () => {
    const diagnostics = createDiagnostics();
    for (let index = 0; index < 40; index += 1) diagnostics.skip(`s${index}`, 1, "disabled");
    // 最旧的 s0 被淘汰。
    expect(diagnostics.read("s0")).toEqual([]);
    expect(diagnostics.read("s39").length).toBe(1);
  });
});

describe("配置键", () => {
  it("二期默认关闭压缩", () => {
    expect(PLUGIN_DEFAULTS.compactionEnabled).toBe(false);
    expect(pluginConfig({}).compactionEnabled).toBe(false);
  });

  it("默认值与计划一致", () => {
    expect(PLUGIN_DEFAULTS.keepRecentTurns).toBe(1);
    expect(PLUGIN_DEFAULTS.minTokens).toBe(20000);
    expect(PLUGIN_DEFAULTS.minGainTokens).toBe(2000);
    expect(PLUGIN_DEFAULTS.maxEditsPerPass).toBe(32);
    expect(PLUGIN_DEFAULTS.ledgerDir).toBe("");
  });

  it("MVP 只加 6 个键（每多一个键就多一个整行插件消失的失败模式）", () => {
    expect(PLUGIN_KEYS.size).toBe(9); // 一期 3 个 + 二期 6 个
  });

  it("插件键与宿主键不重叠", () => {
    for (const key of PLUGIN_KEYS) expect(HOST_KEYS).not.toContain(key);
  });

  it("显式开启生效", () => {
    expect(pluginConfig({ compactionEnabled: true }).compactionEnabled).toBe(true);
  });

  it("0 是合法值（不设下限），负数回退默认", () => {
    expect(pluginConfig({ minTokens: 0 }).minTokens).toBe(0);
    expect(pluginConfig({ minGainTokens: 0 }).minGainTokens).toBe(0);
    expect(pluginConfig({ minTokens: -1 }).minTokens).toBe(PLUGIN_DEFAULTS.minTokens);
  });

  it("非数字回退默认", () => {
    expect(pluginConfig({ maxEditsPerPass: "32" }).maxEditsPerPass).toBe(PLUGIN_DEFAULTS.maxEditsPerPass);
    expect(pluginConfig({ minTokens: Number.NaN }).minTokens).toBe(PLUGIN_DEFAULTS.minTokens);
  });

  it("ledgerDir 接受字符串", () => {
    expect(pluginConfig({ ledgerDir: "/tmp/x" }).ledgerDir).toBe("/tmp/x");
    expect(pluginConfig({ ledgerDir: 42 }).ledgerDir).toBe("");
  });
});
