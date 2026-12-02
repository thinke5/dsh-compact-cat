import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

/**
 * 面板外壳（第二轮截图定稿）：
 * - 标题栏整行移除：标题、模型 / 窗口文本、展开 / 折叠图标、“全部历史 / 当前窗口”切换都不留；
 * - 列表正上方只有一个折叠按钮，同一个按钮在“折叠”与“展开”两态之间切换；
 * - 紧凑 / 舒适开关移除，固定紧凑；
 * - 列表与详情之间保留可拖拽的分隔线。
 */
const view = readFileSync(new URL("../../src/client/TrajectoryView.tsx", import.meta.url), "utf8");
const chrome = readFileSync(new URL("../../src/client/chrome.tsx", import.meta.url), "utf8");

/** 视图组件的渲染部分（从 `export function TrajectoryView` 到文件末）。 */
const render = view.slice(view.indexOf("export function TrajectoryView"));

describe("面板外壳", () => {
  it("不再渲染标题栏与模型窗口文本", () => {
    // 弹层标题用的是 cc-dialoghead 里的 cc-title，标题栏那行已整行删除
    expect(render).not.toMatch(/className="cc-bar"\n?\s*<span className="cc-title"/);
    expect(render).not.toContain("session.contextWindow");
    expect(render).not.toContain('t("header.title")');
  });

  it("没有视野切换，也没有紧凑 / 舒适", () => {
    expect(render).not.toContain("<ScopeToggle");
    expect(render).not.toContain('"compact" : "comfort"');
    expect(render).not.toMatch(/toolbar\.(density|comfort)/);
  });

  it("列表上方只有一个折叠按钮，两态共用一个按钮", () => {
    // 按钮体里只有一个 <Icon …/>，用 [^<] 段把两行串起来
    const toggle = /className="cc-fold"([^]*?)<\/button>/.exec(render)?.[1] ?? "";
    expect(toggle).not.toBe("");
    // 同一个按钮按状态切 label / 图标 / aria-pressed
    expect(toggle).toContain("aria-pressed");
    expect(toggle).toMatch(/Icon name=\{allCollapsed \? "collapse" : "expand"\}/);
    expect(render).toContain("onClick={allCollapsed ? expandAll : collapseAll}");
  });

  it("折叠按钮是列表卡片的顶栏，不是独立浮块", () => {
    const list = /<div className="cc-list"[^]*?<\/div>\s*\{error/.exec(render)?.[0] ?? "";
    expect(list).toContain('className="cc-cardbar"');
    expect(list).toContain('className="cc-fold"');
    // 顶栏之外不再有第二处折叠按钮
    expect(render.match(/className="cc-fold"/g)?.length).toBe(1);
  });

  it("图标两态形状不同，并且不再是两个三角块", () => {
    expect(chrome).not.toContain("zM4 7l8 5-8 5V7");
    const paths = [...chrome.matchAll(/^ {2}(\w+): \[$/gm)].map((match) => match[1]);
    expect(paths).toEqual(expect.arrayContaining(["collapse", "expand"]));
    expect(chrome).toMatch(/~折叠|折叠 \/ 展开/);
  });

  it("分隔线仍在", () => {
    expect(render).toContain("<SplitHandle");
  });

  it("图标只剩展开、折叠与关闭", () => {
    const names = [...chrome.matchAll(/^ {2}(\w+): \[/gm)].map((match) => match[1]);
    expect(names.sort()).toEqual(["close", "collapse", "expand"]);
  });
});
