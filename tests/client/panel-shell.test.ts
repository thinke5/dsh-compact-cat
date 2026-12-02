import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

/**
 * 两条入口路径必须渲染同一个外壳。
 *
 * `.cc-root` 用 `height:100%` + `flex:1` 撑开列表，完全依赖父链给出确定高度；
 * 只有套上 `.cc-panel-host`（height:100%; min-height:0; padding）这一步，
 * 宿主侧栏的 pane 高度才会传下来。早期宿主侧直接渲染 `TrajectoryView`，
 * 少这一层的结果就是面板打开后一片空白。
 */
const source = readFileSync(new URL("../../src/client/index.tsx", import.meta.url), "utf8");

describe("侧栏 tab 主体", () => {
  it("宿主侧注册的组件走 TrajectoryPanel 外壳，而不是裸 TrajectoryView", () => {
    const body = /function viewOf[\s\S]*?\n}/.exec(source)?.[0] ?? "";
    expect(body).toContain("<TrajectoryPanel");
    expect(body).not.toContain("<TrajectoryView");
  });

  it("外壳本身带 cc-panel-host 容器", async () => {
    const launcher = readFileSync(
      new URL("../../src/client/LauncherPanel.tsx", import.meta.url),
      "utf8",
    );
    expect(launcher).toContain('className="cc-panel-host"');
  });
});
