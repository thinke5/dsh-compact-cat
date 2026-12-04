import { describe, expect, it } from "vite-plus/test";
import type { DetailView } from "../../src/trajectory/types.js";
import { resultPairOf } from "../../src/client/result-pair.js";

/**
 * 详情“结果”tab 与工具轨迹同构：同时给出原始结果与渲染结果，渲染结果在前。
 * 原始结果必须是进入上下文前的结构（结果内容块 / 参数对象），渲染结果是纯文本。
 *
 * 顺序与取舍由纯函数 `resultPairOf` 决定：视图只按它给出的两段渲染，
 * 两段都以纯文本放进 `<pre>`，不当 HTML。
 */
function detail(overrides: Partial<DetailView> = {}): DetailView {
  return { kind: "call", label: "read src/a.ts", tokens: { input: 1 }, ...overrides };
}

describe("结果的两段", () => {
  it("渲染结果在前，原始结果在后", () => {
    const pair = resultPairOf(detail({ result: "第一行\n第二行", resultRaw: '[{"type":"text"}]' }));
    expect(pair).toEqual([
      { part: "rendered", text: "第一行\n第二行", missing: false },
      { part: "raw", text: '[{"type":"text"}]', missing: false },
    ]);
  });

  it("只有渲染结果时，原始结果段标记为缺失", () => {
    const pair = resultPairOf(detail({ result: "只有渲染" }));
    expect(pair.map((section) => section.part)).toEqual(["rendered", "raw"]);
    expect(pair[0]?.text).toBe("只有渲染");
    expect(pair[1]?.text).toBeUndefined();
    expect(pair[1]?.missing).toBe(true);
  });

  it("只有原始结果时，渲染结果段标记为缺失", () => {
    const pair = resultPairOf(detail({ resultRaw: "[]" }));
    expect(pair[0]?.missing).toBe(true);
    expect(pair[1]?.text).toBe("[]");
  });

  it("空串与两边都没有一样：两段都缺失", () => {
    const pair = resultPairOf(detail({ result: "", resultRaw: "" }));
    expect(pair.every((section) => section.missing === true)).toBe(true);
    expect(resultPairOf(detail())).toHaveLength(2);
  });

  it("两段都是纯文本：原始结果保持内容块结构，不做解析", () => {
    const pair = resultPairOf(detail({ resultRaw: '[{"type":"text","text":"x"},{"type":"image"}]' }));
    expect(pair[1]?.text).toContain('"type":"image"');
  });
});
