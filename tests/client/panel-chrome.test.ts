import { describe, expect, it } from "vite-plus/test";
import {
  DOCK_DEFAULT,
  DOCK_MIN,
  DRAG_EVENTS,
  ICON_NAMES,
  dockCeiling,
  dockHeightAt,
} from "../../src/client/chrome.js";

/**
 * 面板外壳的小部件只导出常量与纯函数，这里断言这些导出：
 * - 图标只剩展开、折叠与关闭三个；
 * - 分隔线的高度换算夹在上下限之间；
 * - 拖拽期间挂在 window 上的事件含 `pointercancel`，卸载时才能成对摘掉。
 */
describe("面板外壳小部件", () => {
  it("图标只剩展开、折叠与关闭", () => {
    expect([...ICON_NAMES].sort()).toEqual(["close", "collapse", "expand"]);
  });

  it("详情区高度有下限与上限", () => {
    expect(DOCK_MIN).toBeGreaterThan(0);
    expect(DOCK_DEFAULT).toBeGreaterThanOrEqual(DOCK_MIN);
    expect(dockCeiling(100)).toBe(DOCK_MIN);
    expect(dockCeiling(1000)).toBe(700);
  });

  it("往上拖详情变高，往下拖变矮，都夹在上下限之间", () => {
    expect(dockHeightAt(260, 100, 60, 1000)).toBe(300);
    expect(dockHeightAt(260, 100, 140, 1000)).toBe(220);
    expect(dockHeightAt(260, 100, 5000, 1000)).toBe(DOCK_MIN);
    expect(dockHeightAt(260, 100, -5000, 1000)).toBe(700);
  });

  it("拖拽监听包含 pointercancel，结束时能成对摘掉", () => {
    expect([...DRAG_EVENTS]).toEqual(["pointermove", "pointerup", "pointercancel"]);
  });
});
