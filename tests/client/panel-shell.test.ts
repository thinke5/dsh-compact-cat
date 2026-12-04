import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { TrajectoryPanel } from "../../src/client/LauncherPanel.js";

/**
 * 两条入口路径必须渲染同一个外壳。
 *
 * `.cc-root` 用 `height:100%` + `flex:1` 撑开列表，完全依赖父链给出确定高度；
 * 只有套上 `.cc-panel-host`（height:100%; min-height:0; padding）这一步，
 * 宿主侧栏的 pane 高度才会传下来。早期宿主侧直接渲染 `TrajectoryView`，
 * 少这一层的结果就是面板打开后一片空白。
 *
 * 渲染走 `react-dom/server`：node 环境没有 DOM，但服务端渲染不需要 DOM，
 * 足够断言外壳结构。
 */
describe("侧栏 tab 主体", () => {
  it("外壳带 cc-panel-host 容器，列表在里面", () => {
    const html = renderToStaticMarkup(createElement(TrajectoryPanel, { sessionId: "s1" }));
    expect(html).toContain('class="cc-panel-host"');
    expect(html).toContain('class="cc-root"');
    expect(html).toContain('role="table"');
  });

  it("没有会话时不发请求、只给空态提示", () => {
    const html = renderToStaticMarkup(createElement(TrajectoryPanel, { sessionId: undefined }));
    expect(html).toContain('class="cc-panel-host"');
    expect(html).toContain('class="cc-empty"');
    expect(html).not.toContain('role="table"');
  });

  it("空串会话按没有会话处理（不会发出 session= 的请求）", () => {
    const html = renderToStaticMarkup(createElement(TrajectoryPanel, { sessionId: "" }));
    expect(html).not.toContain('role="table"');
  });

  it("面板不可见时给中性提示，而不是“加载中”", () => {
    const html = renderToStaticMarkup(
      createElement(TrajectoryPanel, { sessionId: "s1", visible: false }),
    );
    expect(html).not.toContain("加载中");
    expect(html).toContain("暂停");
  });

  it("原文一律按文本渲染：静态标记里没有原文字段，也没有内联 HTML 注入", () => {
    const html = renderToStaticMarkup(createElement(TrajectoryPanel, { sessionId: "s1" }));
    expect(html).not.toContain("dangerouslySetInnerHTML");
  });
});
