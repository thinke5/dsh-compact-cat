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

  it("宿主压缩的 shadowedRange 会遮蔽原文，并从本轮累计里扣除", () => {
    const events = loadFixture();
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

describe("只有工具调用的助手消息", () => {
  const events: RawEvent[] = [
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
