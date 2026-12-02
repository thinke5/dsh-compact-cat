import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

/**
 * 行内的工具名 / 注入名 tag 必须包在自己的容器里。
 *
 * `.cc-badge` 的样式（`padding:0 5px`、圆角、边框）只属于徽标；早期把 tag
 * 直接挂在 `.cc-badge` 上，于是 `bash`、`agent-instructions` 也长成胶囊，
 * 与旁边的“已压缩”“报错”徽标串在一起，行首看起来像样式的 bug。
 */
const view = readFileSync(new URL("../../src/client/TrajectoryView.tsx", import.meta.url), "utf8");
const styles = readFileSync(new URL("../../src/client/styles.css", import.meta.url), "utf8");

describe("行内 tag", () => {
  it("工具名渲染成 cc-tag，而不是借用 cc-badge", () => {
    const row = /function Row\([\s\S]*?\n}/.exec(view)?.[0] ?? "";
    expect(row).toContain('className="cc-tag"');
    expect(row).not.toMatch(/className="cc-badge">\s*\{item\.tool\}/);
  });

  it("cc-tag 不带徽标的内边距与边框", () => {
    const rule = /\.cc-tag\s*\{([^}]*)\}/.exec(styles)?.[1] ?? "";
    expect(rule).not.toBe("");
    expect(rule).not.toContain("border");
    expect(rule).not.toContain("padding:0 5px");
  });
});
