import { describe, expect, it } from "vite-plus/test";
import type { ContextItem } from "../../src/trajectory/types.js";
import { tagText } from "../../src/client/items.js";

/**
 * 行内的工具名 / 注入名 tag 必须包在自己的容器里。
 *
 * `.cc-badge` 的样式（`padding:0 5px`、圆角、边框）只属于徽标；早期把 tag
 * 直接挂在 `.cc-badge` 上，于是 `bash`、`agent-instructions` 也长成胶囊，
 * 与旁边的“已压缩”“报错”徽标串在一起，行首看起来像样式的 bug。
 */
function node(kind: ContextItem["kind"], tool?: string): ContextItem {
  return {
    id: "i1",
    ref: { seq: 1 },
    kind,
    tool,
    label: "x",
    visible: true,
    tokens: { input: 0 },
    children: [],
  } as ContextItem;
}

describe("行内 tag", () => {
  it("只有注入、调用与子调用显示工具名", () => {
    expect(tagText(node("call", "bash"))).toBe("bash");
    expect(tagText(node("sub", "read"))).toBe("read");
    expect(tagText(node("inject", "agent-instructions"))).toBe("agent-instructions");
  });

  it("用户、助手与压缩条目没有行首 tag", () => {
    expect(tagText(node("user", "bash"))).toBeUndefined();
    expect(tagText(node("assistant", "bash"))).toBeUndefined();
    expect(tagText(node("compaction", "bash"))).toBeUndefined();
  });

  it("调用类条目没有工具名时不显示空 tag", () => {
    expect(tagText(node("call"))).toBeUndefined();
  });
});
