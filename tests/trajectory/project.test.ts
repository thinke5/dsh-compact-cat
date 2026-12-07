import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import type { RawEvent } from "../../src/trajectory/events.js";
import { projectTrajectory } from "../../src/trajectory/project.js";

const fixture = fileURLToPath(new URL("../fixtures/session-mini.jsonl", import.meta.url));

/** 读取夹具：首行是会话头，其余按 seq 排好的事件。 */
function loadFixture(): RawEvent[] {
  return readFileSync(fixture, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RawEvent)
    .filter((event) => event.type !== "session");
}

describe("上下文树投影", () => {
  it("按轮次分组，并区分用户消息与注入", () => {
    const snapshot = projectTrajectory(loadFixture());
    expect(snapshot.turns.map((turn) => turn.turn)).toEqual([1, 2, 3]);
    const first = snapshot.turns[0]?.items ?? [];
    const user = first.find((item) => item.kind === "user");
    expect(user?.label).toContain("错误码详情");
    expect(first.filter((item) => item.kind === "inject").map((item) => item.tool)).toEqual([
      "agent-instructions",
      "runtime-context",
      "skill-catalog",
      "time-context",
    ]);
    expect(first.filter((item) => item.kind === "call").length).toBe(8);
    expect(snapshot.session.title).toBe("错误码详情查询top参数填充");
  });

  it("子调用挂在父调用下，id 带父调用前缀", () => {
    const snapshot = projectTrajectory(loadFixture());
    const call = snapshot.turns[0]?.items.find((item) => item.kind === "call");
    expect(call?.tool).toBe("run_code");
    expect(call?.children.map((child) => child.tool)).toEqual(["grep"]);
    expect(call?.children[0]?.id).toBe(`${call?.id}>call_00_OVIVOEKFqdU0xSHGMeM53860:ptc:1`);
    const multi = snapshot.turns[0]?.items.find((item) => item.children.length === 2);
    expect(multi?.children.map((child) => child.label)).toEqual([
      "read src/pages/error-code/user-error-code-panel.tsx",
      "read src/pages/error-code/analysis.ts",
    ]);
  });

  it("统计调用、子调用与上下文条目数", () => {
    const snapshot = projectTrajectory(loadFixture());
    expect(snapshot.stats.calls).toBe(11);
    expect(snapshot.stats.subs).toBe(15);
    expect(snapshot.turnCount).toBe(3);
    expect(snapshot.compactions).toBe(0);
  });

  it("起点可见随轮次累加，且等于系统提示词与工具 schema 之和", () => {
    const snapshot = projectTrajectory(loadFixture());
    const [first, second] = snapshot.turns;
    expect(first?.openTokens).toBe(snapshot.system.tokens);
    expect(second?.openTokens).toBe(first?.closeTokens);
    expect(first?.closeTokens).toBe((first?.openTokens ?? 0) + (first?.grewTokens ?? 0));
    expect(snapshot.system.tools).toEqual([{ name: "run_code", tokens: expect.any(Number) }]);
  });

  it("被 replace 遮蔽的调用与结果仍列出，标为不可见", () => {
    const events = loadFixture();
    const call = events.find((event) => event.type === "tool/call")!;
    const result = events.find((event) => event.type === "tool/result")!;
    const replace = (startSeq: number): RawEvent =>
      ({
        type: "tool/result",
        seq: 9000 + startSeq,
        data: { message: { role: "tool", content: [{ type: "text", text: "已压缩" }] } },
        surfaceOp: { op: "replace", startSeq, endSeq: startSeq },
      }) as unknown as RawEvent;
    const snapshot = projectTrajectory([...events, replace(call.seq), replace(result.seq)]);
    const items = snapshot.turns.flatMap((turn) => turn.items);
    const callItem = items.find((entry) => entry.ref.seq === call.seq);
    const resultItem = items.find((entry) => entry.resultShadowed?.ref.seq === result.seq);
    expect(callItem?.visible).toBe(false);
    expect(callItem?.shadowed?.[0]?.ref.seq).toBe(call.seq);
    expect(resultItem?.resultShadowed?.tokens.input).toBeGreaterThan(0);
    expect(snapshot.compactions).toBe(2);
  });

  it("处理结果落到条目上：调用与结果各自记摘 / 删", () => {
    const events = loadFixture();
    const call = events.find((event) => event.type === "tool/call")!;
    const result = events.find((event) => event.type === "tool/result" && event.seq > call.seq)!;
    const prune = (startSeq: number, endSeq: number, seq: number): RawEvent =>
      ({
        type: "compaction/prune",
        seq,
        data: { turn: 1, shadowedRange: { start: startSeq, end: endSeq } },
      }) as unknown as RawEvent;
    // 只剪结果：调用仍可见，结果那一侧记删。
    const resultOnly = projectTrajectory([...events, prune(result.seq, result.seq, 9800)]);
    const item = resultOnly.turns
      .flatMap((turn) => turn.items)
      .find((entry) => entry.ref.seq === call.seq);
    expect(item?.visible).toBe(true);
    expect(item?.fate).toBeUndefined();
    expect(item?.resultFate).toBe("prune");
    // 整段剪掉：调用自己也记删。
    const both = projectTrajectory([...events, prune(call.seq, result.seq, 9801)]);
    const whole = both.turns
      .flatMap((turn) => turn.items)
      .find((entry) => entry.ref.seq === call.seq);
    expect(whole?.visible).toBe(false);
    expect(whole?.fate).toBe("prune");
    expect(whole?.resultFate).toBe("prune");
    // 没被压缩的调用两边都不记，界面据此标“留”。
    const plain = projectTrajectory(events).turns
      .flatMap((turn) => turn.items)
      .find((entry) => entry.ref.seq === call.seq);
    expect(plain?.fate).toBeUndefined();
    expect(plain?.resultFate).toBeUndefined();
  });

  it("宿主压缩的 shadowedRange 会遮蔽原文，并从本轮累计里扣除", () => {    const events = loadFixture();
    const call = events.find((event) => event.type === "tool/call")!;
    const result = events.find((event) => event.type === "tool/result" && event.seq > call.seq)!;
    const plain = projectTrajectory(events);
    const summary = {
      type: "compaction/summary",
      seq: 9500,
      data: {
        turn: 1,
        shadowedRange: { start: call.seq, end: result.seq },
        shadowedTokenCount: 1,
        message: { role: "user", content: [{ type: "text", text: "旧内容摘录" }] },
      },
      surfaceOp: { op: "replace", startSeq: call.seq, endSeq: result.seq },
    } as unknown as RawEvent;
    const compacted = projectTrajectory([...events, summary]);
    const items = compacted.turns.flatMap((turn) => turn.items);
    expect(items.find((item) => item.ref.seq === call.seq)?.visible).toBe(false);
    expect(compacted.compactions).toBe(1);
    expect(compacted.turns[0]!.closeTokens).toBeLessThan(plain.turns[0]!.closeTokens);
    expect(items.some((item) => item.label.includes("旧内容摘录"))).toBe(true);
  });

  it("只加载最近 N 轮，并报告更早的轮数", () => {
    const snapshot = projectTrajectory(loadFixture(), { recentTurns: 1 });
    expect(snapshot.turns.map((turn) => turn.turn)).toEqual([3]);
    expect(snapshot.earlierTurns).toBe(2);
    expect(snapshot.turns[0]?.openTokens).toBeGreaterThan(0);
  });

  it("一期没有压缩，所有候选都记为 defer", () => {
    const snapshot = projectTrajectory(loadFixture());
    expect(snapshot.defer.count).toBeGreaterThan(0);
    expect(snapshot.defer.byTool.some((row) => row.tool === "read")).toBe(true);
    expect(snapshot.defer.tokens).toBeGreaterThan(0);
  });

  it("没有工具调用时不崩溃", () => {
    const snapshot = projectTrajectory([]);
    expect(snapshot.turns).toEqual([]);
    expect(snapshot.stats.totalTokens).toBe(0);
  });
});

describe("压缩计数与遮蔽区间", () => {
  const call = (events: RawEvent[]): RawEvent => events.find((e) => e.type === "tool/call")!;
  const result = (events: RawEvent[]): RawEvent =>
    events.find((e) => e.type === "tool/result" && e.seq > call(events).seq)!;

  /** 宿主先写计量事件、再写一条同区间的 replace：这是最常见的一组。 */
  function pair(events: RawEvent[]): RawEvent[] {
    const from = call(events).seq;
    const to = result(events).seq;
    return [
      ...events,
      {
        type: "compaction/summary",
        seq: 9500,
        data: {
          turn: 1,
          shadowedRange: { start: from, end: to },
          message: { role: "user", content: [{ type: "text", text: "旧内容摘录" }] },
        },
      } as unknown as RawEvent,
      {
        type: "tool/result",
        seq: 9501,
        data: { turn: 1, message: { role: "tool", content: [{ type: "text", text: "替身" }] } },
        surfaceOp: { op: "replace", startSeq: from, endSeq: to },
      } as unknown as RawEvent,
    ];
  }

  it("同一区间的计量事件与 replace 只算一次压缩，也只扣一次 token", () => {
    const events = loadFixture();
    const only = projectTrajectory([...events, pair(events)[events.length]!]);
    const both = projectTrajectory(pair(events));
    expect(both.compactions).toBe(1);
    expect(both.turns[0]!.closeTokens).toBe(only.turns[0]!.closeTokens);
  });

  it("旧数据把区间写在 compaction 自己的 surfaceOp 上时，遮蔽仍然生效", () => {
    const events = loadFixture();
    const from = call(events).seq;
    const to = result(events).seq;
    const legacy = {
      type: "compaction/prune",
      seq: 9600,
      data: { turn: 1, message: { role: "user", content: [{ type: "text", text: "摘录" }] } },
      surfaceOp: { op: "replace", startSeq: from, endSeq: to },
    } as unknown as RawEvent;
    const snapshot = projectTrajectory([...events, legacy]);
    const items = snapshot.turns.flatMap((turn) => turn.items);
    expect(items.find((item) => item.ref.seq === from)?.visible).toBe(false);
    expect(snapshot.compactions).toBe(1);
  });

  it("畸形区间不遮蔽任何东西，也不拖死投影", () => {
    const events = loadFixture();
    const target = call(events).seq;
    const evil = [
      // 跨度大到足以拖死进程，但有界：实现未校验时会跑很久后失败，而不是直接 OOM。
      { startSeq: 1, endSeq: 2_000_000 },
      { startSeq: 50, endSeq: 10 },
      { startSeq: String(target), endSeq: String(target + 5) },
      { startSeq: Number.NaN, endSeq: target },
      { startSeq: target, endSeq: Number.POSITIVE_INFINITY },
    ].map(
      (surfaceOp, index) =>
        ({
          type: "tool/result",
          seq: 9700 + index,
          data: { turn: 1, message: { role: "tool", content: [{ type: "text", text: "x" }] } },
          surfaceOp: { op: "replace", ...surfaceOp },
        }) as unknown as RawEvent,
    );
    const snapshot = projectTrajectory([...events, ...evil]);
    const items = snapshot.turns.flatMap((turn) => turn.items);
    expect(items.find((item) => item.ref.seq === target)?.visible).toBe(true);
    expect(snapshot.compactions).toBe(0);
  });
});

describe("系统底噪与轮次起点", () => {
  const events: RawEvent[] = [
    { type: "turn/start", seq: 1, data: { turn: 1 } },
    { type: "step/start", seq: 2, data: { turn: 1, step: 1 } },
    {
      type: "system/message",
      seq: 3,
      data: { turn: 1, message: { role: "system", content: [{ type: "text", text: "SYS" }] } },
    },
    {
      type: "developer/message",
      seq: 4,
      data: { turn: 1, message: { role: "developer", content: [{ type: "text", text: "DEV" }] } },
    },
    {
      type: "user/message",
      seq: 5,
      data: { turn: 1, message: { role: "user", content: [{ type: "text", text: "hi" }] } },
    },
  ];

  it("首轮 developer 消息只计一次：既进底噪就不再进本轮新增", () => {
    const snapshot = projectTrajectory(events);
    const turn = snapshot.turns[0]!;
    const listed = turn.items.reduce((total, item) => total + item.tokens.input, 0);
    // 底噪只有系统提示词；developer 消息作为条目出现在本轮新增里。
    expect(snapshot.system.tokens).toBe(9);
    expect(turn.items.some((item) => item.tool !== undefined || item.kind === "inject")).toBe(true);
    expect(turn.closeTokens).toBe(snapshot.system.tokens + listed);
  });

  it("轮次编号从 0 开始时树不为空", () => {
    const zero = events.map((event) => ({
      ...event,
      data: { ...event.data, turn: 0 },
    })) as RawEvent[];
    const snapshot = projectTrajectory(zero);
    expect(snapshot.turns.map((turn) => turn.turn)).toEqual([0]);
    expect(snapshot.turns[0]!.items.length).toBeGreaterThan(0);
  });
});

describe("统计口径", () => {
  it("工具调用与子调用只算已加载窗口内的", () => {
    const snapshot = projectTrajectory(loadFixture(), { recentTurns: 1 });
    const flat = snapshot.turns.flatMap((turn) => turn.items).flatMap((item) => [item, ...item.children]);
    expect(snapshot.stats.calls).toBe(flat.filter((item) => item.kind === "call").length);
    expect(snapshot.stats.subs).toBe(flat.filter((item) => item.kind === "sub").length);
    expect(snapshot.stats.calls).toBeLessThan(11);
  });

  it("defer 统计读条目上已挂的判定，与列表显示同源", () => {
    const snapshot = projectTrajectory(loadFixture());
    const flat = snapshot.turns
      .flatMap((turn) => turn.items)
      .flatMap((item) => [item, ...item.children]);
    const candidates = flat.filter((item) => item.kind === "call" || item.kind === "sub");
    expect(candidates.every((item) => item.policy?.decision.action === "defer")).toBe(true);
    expect(snapshot.defer.count).toBe(candidates.length);
  });
});

describe("只有工具调用的助手消息", () => {  const events: RawEvent[] = [
    {
      type: "assistant/message",
      seq: 1,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          content: [{ type: "tool-call", id: "call_x", name: "bash", arguments: "{}" }],
        },
      },
    },
    {
      type: "assistant/message",
      seq: 2,
      data: {
        turn: 1,
        step: 1,
        message: { role: "assistant", content: [{ type: "text", text: "先看一下目录" }] },
      },
    },
  ];

  it("没有正文时标注为仅工具调用，并打上弱化标记", () => {
    const items = projectTrajectory(events).turns[0]?.items ?? [];
    const only = items.find((item) => item.ref.seq === 1);
    expect(only?.label).toBe("（仅工具调用）");
    expect(only?.toolCallOnly).toBe(true);
  });

  it("有正文时仍显示正文，不打弱化标记", () => {
    const items = projectTrajectory(events).turns[0]?.items ?? [];
    const written = items.find((item) => item.ref.seq === 2);
    expect(written?.label).toBe("先看一下目录");
    expect(written?.toolCallOnly).toBeUndefined();
  });
});
