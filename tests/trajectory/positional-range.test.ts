/**
 * §4.0 先决修复的回归测试。
 *
 * 宿主的 `shadowedRange` 是 **surface 位置区间**（`start` 可以大于 `end`），
 * `shadowedSeqs` 才是权威集合（dsh-compaction/src/types.ts L108–115）。
 * 一期按数值 seq 区间展开，会在「先小 replace、再宿主大 summary」时让遮蔽凭空消失。
 *
 * 这些测试在修复前必须全部失败。
 */
import { describe, expect, it } from "vite-plus/test";
import type { RawEvent } from "../../src/trajectory/events.js";
import { fatesOf, shadowRangeOf, shadowSeqsOf } from "../../src/trajectory/events.js";
import { projectTrajectory } from "../../src/trajectory/project.js";

/** 构造一条原生 append 的 tool/result（src 指向 tool/call，§6.1.2 的判据）。 */
function toolResult(seq: number, callSeq: number, text = `result-${seq}`): RawEvent {
  return {
    type: "tool/result",
    seq,
    data: {
      message: {
        role: "tool",
        source: { kind: "tool", callId: `call-${callSeq}` },
        toolCallId: `call-${callSeq}`,
        content: [{ type: "text", text }],
      },
    },
    surfaceOp: "append",
    sourceEventSeqs: [callSeq],
  } as unknown as RawEvent;
}

function toolCall(seq: number, callId = `call-${seq}`): RawEvent {
  return {
    type: "tool/call",
    seq,
    data: { callId, name: "bash", arguments: '{"command":"ls"}' },
  } as unknown as RawEvent;
}

function turnStart(seq: number, turn: number): RawEvent {
  return { type: "turn/start", seq, data: { turn } } as unknown as RawEvent;
}

/** 宿主的 compaction/prune：shadowedRange 是位置区间，shadowedSeqs 是权威集合。 */
function prune(seq: number, range: { start: number; end: number }, seqs: number[]): RawEvent {
  return {
    type: "compaction/prune",
    seq,
    data: { shadowedRange: range, shadowedSeqs: seqs, shadowedTokenCount: 10 },
  } as unknown as RawEvent;
}

describe("shadowedSeqs 是权威集合", () => {
  it("shadowSeqsOf 读出 shadowedSeqs", () => {
    expect(shadowSeqsOf(prune(10, { start: 3, end: 5 }, [3, 4, 5]))).toEqual([3, 4, 5]);
  });

  it("shadowedSeqs 缺失时返回 undefined（交由调用方回退区间）", () => {
    const legacy = {
      type: "compaction/prune",
      seq: 10,
      data: { shadowedRange: { start: 3, end: 5 } },
    } as unknown as RawEvent;
    expect(shadowSeqsOf(legacy)).toBeUndefined();
  });

  it("shadowedSeqs 为空数组时是空集合，不是回退", () => {
    expect(shadowSeqsOf(prune(10, { start: 3, end: 5 }, []))).toEqual([]);
  });

  it("shadowedSeqs 里的非法项被过滤（外部磁盘数据）", () => {
    const evil = {
      type: "compaction/prune",
      seq: 10,
      data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3, "x", -1, 1.5, null, 4] },
    } as unknown as RawEvent;
    expect(shadowSeqsOf(evil)).toEqual([3, 4]);
  });

  it("shadowedSeqs 超长时被截断到上限（防内存放大）", () => {
    const seqs = Array.from({ length: 5000 }, (_, i) => i);
    const huge = {
      type: "compaction/prune",
      seq: 10,
      data: { shadowedRange: { start: 0, end: 4999 }, shadowedSeqs: seqs },
    } as unknown as RawEvent;
    const got = shadowSeqsOf(huge);
    expect(got).toBeDefined();
    expect(got!.length).toBeLessThanOrEqual(100_000);
  });

  it("fatesOf 按 shadowedSeqs 展开，而不是按数值区间", () => {
    // 位置区间 start=7 > end=5：数值展开会产出空集或错误集合。
    const event = prune(10, { start: 7, end: 5 }, [3, 4, 5]);
    const fates = fatesOf([event]);
    expect(fates.get(3)).toBe("prune");
    expect(fates.get(4)).toBe("prune");
    expect(fates.get(5)).toBe("prune");
    // 数值区间 5..7 里的 seq 6、7 不该被算进去。
    expect(fates.get(6)).toBeUndefined();
    expect(fates.get(7)).toBeUndefined();
  });

  it("shadowedSeqs 与数值区间不一致时以 shadowedSeqs 为准", () => {
    // 区间说 3..5，shadowedSeqs 只说 [3]：只有 3 被遮蔽。
    const fates = fatesOf([prune(10, { start: 3, end: 5 }, [3])]);
    expect(fates.get(3)).toBe("prune");
    expect(fates.get(4)).toBeUndefined();
    expect(fates.get(5)).toBeUndefined();
  });
});

describe("位置区间 start > end 合法", () => {
  it("shadowRangeOf 不再拒绝 start > end", () => {
    const range = shadowRangeOf(prune(10, { start: 7, end: 5 }, [3, 4, 5]));
    expect(range).toEqual({ start: 7, end: 5 });
  });

  it("span 上限按位置跨度算，不按 end - start", () => {
    // start > end 时 end - start 为负，不能触发上限拒绝。
    expect(shadowRangeOf(prune(10, { start: 200_000, end: 1 }, [1]))).toEqual({
      start: 200_000,
      end: 1,
    });
  });

  it("非整数与负数仍然拒绝", () => {
    const bad = (start: unknown, end: unknown): RawEvent =>
      ({
        type: "compaction/prune",
        seq: 10,
        data: { shadowedRange: { start, end }, shadowedSeqs: [] },
      }) as unknown as RawEvent;
    expect(shadowRangeOf(bad(1.5, 2))).toBeUndefined();
    expect(shadowRangeOf(bad(-1, 2))).toBeUndefined();
    expect(shadowRangeOf(bad("1", 2))).toBeUndefined();
  });
});

describe("投影层按 shadowedSeqs 遮蔽", () => {
  it("先小 replace、再宿主大 summary，遮蔽不凭空消失", () => {
    // 表面顺序：call(1) result(2) call(3) result(4)
    const events: RawEvent[] = [
      turnStart(0, 1),
      toolCall(1),
      toolResult(2, 1),
      toolCall(3),
      toolResult(4, 3),
      // 我们先小 replace 掉 result(4)：位置区间 start=4 end=4
      prune(5, { start: 4, end: 4 }, [4]),
      {
        type: "tool/result",
        seq: 6,
        data: {
          message: {
            role: "tool",
            source: { kind: "tool", callId: "call-3" },
            toolCallId: "call-3",
            content: [{ type: "text", text: "[占位]" }],
          },
        },
        surfaceOp: { op: "replace", startSeq: 4, endSeq: 4 },
        sourceEventSeqs: [4],
      } as unknown as RawEvent,
      // 宿主随后一次大 summary：位置区间覆盖 surface 上的 [2, 6]（位置 0..1），
      // 位置 start=2 > end=0 的情形由 shadowedSeqs 明确给出。
      {
        type: "compaction/summary",
        seq: 7,
        data: {
          shadowedRange: { start: 2, end: 0 },
          shadowedSeqs: [1, 2, 3, 4, 6],
          shadowedTokenCount: 100,
        },
      } as unknown as RawEvent,
    ];
    const snapshot = projectTrajectory(events, { recentTurns: 0 });
    // 两次压缩都要被数到：按数值区间展开会漏掉大 summary。
    expect(snapshot.compactions).toBe(2);
    const items = snapshot.turns.flatMap((turn) => turn.items);
    const calls = items.filter((item) => item.kind === "call");
    // 两个调用都被遮蔽（call-1 被大 summary 遮，call-3 被大 summary 遮）
    expect(calls.every((item) => item.visible === false)).toBe(true);
  });

  it("位置区间 start > end 时 token 扣减按 shadowedSeqs 求和", () => {
    // 两轮：第一轮留足余量，第二轮被压缩，这样扣减不会被 clamp 到 0。
    const base: RawEvent[] = [
      turnStart(0, 1),
      toolCall(1),
      toolResult(2, 1, "x".repeat(400)),
      { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } } as unknown as RawEvent,
      turnStart(4, 2),
      toolCall(5),
      toolResult(6, 5, "y".repeat(400)),
    ];
    const withSummary = projectTrajectory(
      [
        ...base,
        {
          type: "compaction/summary",
          seq: 7,
          data: {
            shadowedRange: { start: 2, end: 1 },
            shadowedSeqs: [1, 2],
            shadowedTokenCount: 100,
          },
        } as unknown as RawEvent,
      ],
      { recentTurns: 0 },
    );
    const without = projectTrajectory(base, { recentTurns: 0 });
    // 压缩必须真的扣掉 token；若按数值区间（start>end → 空集）则不扣，两边会相等。
    expect(withSummary.compactions).toBe(1);
    expect(withSummary.stats.totalTokens).toBeLessThan(without.stats.totalTokens);
  });
});

describe("restored 第三态", () => {
  it("restore 后节点标为 restored，而不是 prune", () => {
    const original = toolResult(2, 1, "原文内容");
    const placeholder = {
      type: "tool/result",
      seq: 3,
      data: {
        message: {
          role: "tool",
          source: { kind: "tool", callId: "call-1" },
          toolCallId: "call-1",
          content: [{ type: "text", text: "[占位]" }],
        },
      },
      surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
    } as unknown as RawEvent;
    const restored = {
      type: "tool/result",
      seq: 5,
      data: original.data,
      surfaceOp: { op: "replace", startSeq: 3, endSeq: 3 },
      sourceEventSeqs: [3],
    } as unknown as RawEvent;
    const events: RawEvent[] = [
      turnStart(0, 1),
      toolCall(1),
      original,
      prune(4, { start: 2, end: 2 }, [2]),
      placeholder,
      prune(6, { start: 3, end: 3 }, [3]),
      restored,
    ];
    const fates = fatesOf(events);
    // 「后写为准」会把恢复后的节点仍标成 prune。
    expect(fates.get(2)).not.toBe("prune");
  });

  it("restored 是独立的第三态取值", () => {
    const original = toolResult(2, 1, "原文");
    const placeholder = {
      type: "tool/result",
      seq: 3,
      data: {
        message: {
          role: "tool",
          source: { kind: "tool", callId: "call-1" },
          toolCallId: "call-1",
          content: [{ type: "text", text: "[占位]" }],
        },
      },
      surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
    } as unknown as RawEvent;
    const restored = {
      type: "tool/result",
      seq: 5,
      data: original.data,
      surfaceOp: { op: "replace", startSeq: 3, endSeq: 3 },
      sourceEventSeqs: [3],
    } as unknown as RawEvent;
    const fates = fatesOf([
      turnStart(0, 1),
      toolCall(1),
      original,
      prune(4, { start: 2, end: 2 }, [2]),
      placeholder,
      prune(6, { start: 3, end: 3 }, [3]),
      restored,
    ]);
    expect(fates.get(2)).toBe("restored");
  });
});
