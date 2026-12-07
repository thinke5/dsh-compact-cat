import { describe, expect, it } from "vite-plus/test";
import type { ContextItem } from "../../src/trajectory/types.js";
import { fateMark } from "../../src/client/items.js";

/**
 * 行首的处理结果标记只用一个字：行首已经有工具名与签名，再长就挤掉签名了。
 * 调用本身与它的结果可能被分开处理（调用还在、结果被剪掉），此时按更"重"的一侧标。
 */
function item(extra: Partial<ContextItem> = {}): ContextItem {
  return {
    id: "i1",
    ref: { seq: 1 },
    kind: "call",
    tool: "bash",
    label: "bash ls",
    visible: true,
    tokens: { input: 0 },
    children: [],
    ...extra,
  } as ContextItem;
}

describe("处理结果标记", () => {
  it("没有任何处理结果时标留", () => {
    expect(fateMark(item())).toBe("留");
  });

  it("被摘录标摘，被剪掉标删", () => {
    expect(fateMark(item({ fate: "extract" }))).toBe("摘");
    expect(fateMark(item({ fate: "prune" }))).toBe("删");
  });

  it("结果单独被处理时也算在这一行上", () => {
    expect(fateMark(item({ resultFate: "extract" }))).toBe("摘");
    expect(fateMark(item({ resultFate: "prune" }))).toBe("删");
  });

  it("调用与结果处理不同时取更重的一侧：删 > 摘 > 留", () => {
    expect(fateMark(item({ fate: "extract", resultFate: "prune" }))).toBe("删");
    expect(fateMark(item({ fate: "prune", resultFate: "extract" }))).toBe("删");
    expect(fateMark(item({ fate: "extract", resultFate: "extract" }))).toBe("摘");
  });
});
