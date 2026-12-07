import { describe, expect, it } from "vite-plus/test";
import type { ContextItem } from "../../src/trajectory/types.js";
import { signatureOf, tagText } from "../../src/client/items.js";

/**
 * 行首已经有一个工具名标签，签名里不能再重复一遍。
 * `labelOf` 产出的是 `read /path/a.ts`，标签显示 `read` 之后签名只剩 `/path/a.ts`。
 */
function item(extra: Partial<ContextItem> = {}): ContextItem {
  return {
    id: "i1",
    ref: { seq: 1 },
    kind: "call",
    tool: "read",
    label: "read /path/a.ts",
    visible: true,
    tokens: { input: 0 },
    children: [],
    ...extra,
  } as ContextItem;
}

describe("行首签名", () => {
  it("剥掉与标签重复的工具名前缀", () => {
    expect(signatureOf(item())).toBe("/path/a.ts");
    expect(tagText(item())).toBe("read");
  });

  it("签名与工具名完全相同时保留原文，不能剥成空串", () => {
    expect(signatureOf(item({ label: "read" }))).toBe("read");
  });

  it("工具名只是签名的子串而非前缀时不剥", () => {
    expect(signatureOf(item({ label: "grep readme" }))).toBe("grep readme");
    expect(signatureOf(item({ label: "reading /a" }))).toBe("reading /a");
  });

  it("注入类标签已经换成人话，签名原样保留", () => {
    const inject = item({ kind: "inject", tool: "time-context", label: "时间上下文" });
    expect(signatureOf(inject)).toBe("时间上下文");
  });

  it("没有工具名时签名原样保留", () => {
    expect(signatureOf(item({ tool: undefined, label: "（仅工具调用）" }))).toBe("（仅工具调用）");
  });
});
