import { describe, expect, it } from "vite-plus/test";
import type { RawEvent } from "../../src/trajectory/events.js";
import { fatesOf } from "../../src/trajectory/events.js";

/**
 * 处理结果按“最后写下的那次压缩”定：真实会话里 prune 与 summary 的区间会重叠
 * （先 prune 掉一批结果，后面又被一次大 summary 整段盖住），先写的不能算数。
 */
function compaction(type: string, seq: number, start: number, end: number): RawEvent {
  return {
    type,
    seq,
    data: { shadowedRange: { start, end } },
  } as unknown as RawEvent;
}

describe("处理结果归并", () => {
  it("没有任何压缩盖住时全部保留", () => {
    const fates = fatesOf([{ type: "tool/call", seq: 1 } as unknown as RawEvent]);
    expect(fates.get(1)).toBeUndefined();
  });

  it("summary 记为摘，prune 记为删", () => {
    const fates = fatesOf([compaction("compaction/summary", 10, 1, 2), compaction("compaction/prune", 11, 3, 3)]);
    expect(fates.get(1)).toBe("extract");
    expect(fates.get(2)).toBe("extract");
    expect(fates.get(3)).toBe("prune");
  });

  it("区间重叠时以 seq 更大的那次压缩为准", () => {
    // 先 prune、后 summary：最终是摘，不是删。
    const later = fatesOf([compaction("compaction/prune", 10, 1, 1), compaction("compaction/summary", 20, 1, 1)]);
    expect(later.get(1)).toBe("extract");
    // 反过来先 summary、后 prune：最终是删。
    const earlier = fatesOf([compaction("compaction/summary", 10, 1, 1), compaction("compaction/prune", 20, 1, 1)]);
    expect(earlier.get(1)).toBe("prune");
  });

  it("旧数据把区间写在 replace 的 surfaceOp 上时按摘处理", () => {
    const legacy = {
      type: "tool/result",
      seq: 30,
      data: { message: { role: "tool", content: [] } },
      surfaceOp: { op: "replace", startSeq: 5, endSeq: 5 },
    } as unknown as RawEvent;
    // 没有对应的 compaction 事件：仍从模型可见视图里消失，按摘标注而不是留。
    expect(fatesOf([legacy]).get(5)).toBe("extract");
  });

  it("畸形区间不产出任何处理结果", () => {
    const evil = [
      { op: "replace", startSeq: 1, endSeq: 2_000_000 },
      { op: "replace", startSeq: 9, endSeq: 1 },
    ].map(
      (surfaceOp, index) =>
        ({
          type: "tool/result",
          seq: 40 + index,
          data: { message: { role: "tool", content: [] } },
          surfaceOp,
        }) as unknown as RawEvent,
    );
    expect(fatesOf(evil).size).toBe(0);
  });
});
