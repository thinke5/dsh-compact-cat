import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

/**
 * 样式放在独立的 `styles.css` 里，由组件以 `?inline` 取回原文字符串。
 * 不再把 CSS 塞进 TS 字符串常量——那种写法被压成一行，读不了也改不动。
 *
 * 这里只留能挡打包回归与注入风险的两条：导入方式与 `</style>` 安全。
 * 格式（行宽、花括号空格）交给 `vp fmt`，不再用测试断言。
 */
const css = readFileSync(new URL("../../src/client/styles.css", import.meta.url), "utf8");
const view = readFileSync(new URL("../../src/client/TrajectoryView.tsx", import.meta.url), "utf8");
const styleModule = readFileSync(new URL("../../src/client/style.ts", import.meta.url), "utf8");
const entry = readFileSync(new URL("../../src/client/index.tsx", import.meta.url), "utf8");

describe("样式来源", () => {
  it("样式从 CSS 文件导入（抽到 style.ts），而不是内置字符串", () => {
    // 注入逻辑抽到 `style.ts`：侧栏面板与插件页配置表单都要调，
    // 放在 TrajectoryView 里会与 index.tsx 形成循环导入。
    expect(styleModule).toMatch(/import styles from "\.\/styles\.css\?inline";/);
    expect(styleModule).toContain("export function ensureStyle");
    // 两条路径都必须注入，否则插件页整块样式失效（表现为"样式错乱"）。
    expect(view).toContain("ensureStyle");
    expect(entry).toContain("ensureStyle");
  });

  it("插件页配置表单自带 CSS 变量（它不在 .cc-root 里，取不到那里的变量）", () => {
    // 侧栏面板的变量定义在 `.cc-root` 上；插件页没有那个祖先，
    // 依赖它的选择器会整块失效——表现为"配置表单样式错乱"。
    const configBlock = /\.cc-config \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(configBlock).toContain("--cc-config-line");
    expect(configBlock).toContain("--cc-config-muted");
    // 插件页的选择器不得依赖 .cc-root 的变量。
    expect(configBlock).not.toContain("var(--cc-line)");
    expect(configBlock).not.toContain("var(--cc-danger)");
  });

  it("CSS 以文本形式塞进 <style>，因此不得含 </style>", () => {
    expect(css.toLowerCase()).not.toContain("</style");
  });

  it("关键规则仍在", () => {
    for (const selector of [".cc-fold", ".cc-dockbar", ".cc-dockhead", ".cc-tag"]) {
      expect(css).toContain(selector);
    }
  });
});
