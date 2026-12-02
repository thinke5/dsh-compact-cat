import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

/**
 * 样式放在独立的 `styles.css` 里，由组件以 `?inline` 取回原文字符串。
 * 不再把 CSS 塞进 TS 字符串常量——那种写法被压成一行，读不了也改不动。
 */
const css = readFileSync(new URL("../../src/client/styles.css", import.meta.url), "utf8");
const view = readFileSync(new URL("../../src/client/TrajectoryView.tsx", import.meta.url), "utf8");

describe("样式来源", () => {
  it("组件从 CSS 文件导入样式，而不是内置字符串", () => {
    expect(view).toMatch(/import styles from "\.\/styles\.css\?inline";/);
    expect(view).not.toContain("./styles.js");
  });

  it("CSS 文件可读：规则一行一条、没有压成一行的声明块", () => {
    // 每条声明独占一行
    const longLines = css.split("\n").filter((line) => line.length > 160);
    expect(longLines).toEqual([]);
    // 选择器与左花括号之间留空格
    expect(css).not.toMatch(/\.cc-[\w-]+\{/);
  });

  it("关键规则仍在", () => {
    for (const selector of [".cc-fold", ".cc-dockbar", ".cc-dockhead", ".cc-tag"]) {
      expect(css).toContain(selector);
    }
  });
});
