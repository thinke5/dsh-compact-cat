/**
 * 恢复按钮的接线：从「条目详情」到「POST 请求」。
 *
 * 守的是一个具体失败：恢复链路四个模块（client/restore.ts、host/restore-route.ts、
 * PolicyPanel 的按钮、TrajectoryView 的传参）各自都有测试，但**没有任何一环**
 * 断言它们接在一起。接不上时按钮要么不渲染、要么点了没反应，而单测全绿。
 *
 * 这里对源码做结构化断言（组件渲染需要完整 React 宿主，成本远高于收益）：
 * 每条断言都指向一个"断开就必然失效"的事实。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const root = join(import.meta.dirname, "../..");
const view = readFileSync(join(root, "src/client/TrajectoryView.tsx"), "utf8");
const panel = readFileSync(join(root, "src/client/policy-panel.tsx"), "utf8");
const entry = readFileSync(join(root, "src/host/entry.ts"), "utf8");

describe("恢复链路已接线", () => {
  it("TrajectoryView 发出的请求走 requestRestore", () => {
    expect(view).toContain("requestRestore(");
  });

  it("请求里的句柄按 `cc:<session>:<seq>` 构造（与账本同一格式）", () => {
    expect(view).toMatch(/`cc:\$\{sessionId\}:\$\{selected\.ref\.seq\}`/);
  });

  it("onRestore 被传到 PolicyPanel（不传就等于按钮永不渲染）", () => {
    expect(view).toMatch(/<PolicyPanel[\s\S]*?onRestore/);
  });

  it("PolicyPanel 只在 onRestore 存在时渲染按钮", () => {
    expect(panel).toContain("onRestore !== undefined");
  });

  it("宿主注册了写路由", () => {
    expect(entry).toContain("installWriteRoute");
    expect(entry).toContain("createRestoreRoute");
  });

  it("写路由的 marker 入口来自触发层（缺省 false，不乱开轮次）", () => {
    expect(entry).toMatch(/startMarkerTurn:[\s\S]*?markerTurn\?\./);
  });
});
