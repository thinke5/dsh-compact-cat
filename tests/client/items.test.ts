import { describe, expect, it } from "vite-plus/test";
import type { ContextItem } from "../../src/trajectory/types.js";
import { barWidth, flattenItems, itemTokens, maxItemTokens, tagText, tintOf } from "../../src/client/items.js";

/**
 * 行内条长与条长上限必须用同一个口径：早期分子算 `input + output + resultTokens`，
 * 分母只算 `input + resultTokens`，同一条在行内和归一化里不是同一个数。
 * `output` 即将从契约里删掉（恒为 0），所以口径里根本不读它。
 */

function node(id: string, overrides: Partial<ContextItem> = {}): ContextItem {
  return {
    id,
    ref: { seq: 1 },
    kind: "call",
    label: id,
    visible: true,
    tokens: { input: 0 },
    children: [],
    ...overrides,
  } as ContextItem;
}

describe("条目 token 口径", () => {
  it("只算 input 与结果占用", () => {
    const item = node("a", { tokens: { input: 10 }, resultTokens: 5 });
    expect(itemTokens(item)).toBe(15);
  });

  it("没有结果占用时就是 input", () => {
    expect(itemTokens(node("a", { tokens: { input: 7 } }))).toBe(7);
  });

  it("归一化分母与行内分子共用同一个函数", () => {
    const items = [node("a", { tokens: { input: 10 }, resultTokens: 5 })];
    expect(maxItemTokens(items)).toBe(itemTokens(items[0]!));
  });

  it("空列表的分母有下限 10", () => {
    expect(maxItemTokens([])).toBe(10);
  });

  it("条长随 token 单调不减", () => {
    expect(barWidth(0, 1000)).toBe(1);
    expect(barWidth(100, 100_000)).toBeLessThan(barWidth(10_000, 100_000));
    expect(barWidth(10_000, 100_000)).toBeLessThan(barWidth(100_000, 100_000));
    expect(barWidth(100_000, 100_000)).toBe(52);
    // 很短的条目也至少留 2px，行内数字不会和色条叠在一起
    expect(barWidth(1, 100_000)).toBeGreaterThanOrEqual(2);
    // 分子超过分母时不能溢出条长上限
    expect(barWidth(1_000_000, 10)).toBeGreaterThan(52);
  });
});

describe("拍平条目", () => {
  it("多层嵌套全部拍平，顺序为深度优先", () => {
    const tree = [
      node("a", { children: [node("a1", { children: [node("a1x"), node("a1y")] }), node("a2")] }),
      node("b"),
    ];
    expect(flattenItems(tree).map((item) => item.id)).toEqual(["a", "a1", "a1x", "a1y", "a2", "b"]);
  });

  it("没有子调用时原样返回", () => {
    expect(flattenItems([node("a"), node("b")]).map((item) => item.id)).toEqual(["a", "b"]);
    expect(flattenItems([])).toEqual([]);
  });
});

describe("条目配色与行首 tag", () => {
  it("配色只落在五种 tint 上", () => {
    expect(tintOf(node("a", { kind: "call" }))).toBe("call");
    expect(tintOf(node("a", { kind: "sub" }))).toBe("sub");
    expect(tintOf(node("a", { kind: "inject" }))).toBe("inject");
    expect(tintOf(node("a", { kind: "user" }))).toBe("user");
    expect(tintOf(node("a", { kind: "assistant" }))).toBe("assistant");
    // 压缩类没有专属色，落到助手色
    expect(tintOf(node("a", { kind: "compaction" }))).toBe("assistant");
  });

  it("注入与调用类显示工具名，其它不显示", () => {
    expect(tagText(node("a", { kind: "call", tool: "bash" }))).toBe("bash");
    expect(tagText(node("a", { kind: "inject", tool: "agent-instructions" }))).toBe(
      "agent-instructions",
    );
    expect(tagText(node("a", { kind: "sub", tool: "read" }))).toBe("read");
    expect(tagText(node("a", { kind: "user" }))).toBeUndefined();
    expect(tagText(node("a", { kind: "call" }))).toBeUndefined();
  });
});
