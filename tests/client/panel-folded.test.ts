import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

/**
 * 默认视野：前面的轮次照常逐条列出（轮次行仍在），只是各自收起；只有最新一轮展开。
 * 不存在“把前面几轮收成一条”的折叠行。
 */
const view = readFileSync(new URL("../../src/client/TrajectoryView.tsx", import.meta.url), "utf8");
const render = view.slice(view.indexOf("export function TrajectoryView"));

describe("默认收起前面、展开最新一轮", () => {
  it("默认展开最新的 1 轮，由纯函数对账", () => {
    expect(view).toMatch(/DEFAULT_OPEN_TURNS\s*=\s*1/);
    expect(view).toContain("reconcileOpenTurns");
    expect(view).not.toContain("<FoldedTurns");
  });

  it("每个轮次都用自己的 TurnBlock 列出，开合取决于展开集合", () => {
    expect(render).toMatch(/loaded\.map\(\(turn\) => \(\s*<TurnBlock/);
    expect(render).toContain("collapsed={!openTurns.has(turn.turn)}");
  });

  it("加载更早的轮次仍在", () => {
    expect(render).toContain('t("load.older")');
  });
});
