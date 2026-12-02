import { describe, expect, it } from "vite-plus/test";
import { defaultOpenTurns, reconcileOpenTurns } from "../../src/client/turn-state.js";

/**
 * 默认视野：前面的轮次逐条列出，但收起；只有最新一轮展开。
 * 用户点开某一轮后，后续轮询不能把它又关掉。
 */
describe("轮次默认展开规则", () => {
  it("只把最新一轮放进默认展开集合", () => {
    expect([...defaultOpenTurns([1, 2, 3], 1)]).toEqual([3]);
    expect([...defaultOpenTurns([7], 1)]).toEqual([7]);
    expect([...defaultOpenTurns([], 1)]).toEqual([]);
  });

  it("首次取数：前三轮收起、最后一轮展开", () => {
    const next = reconcileOpenTurns([1, 2, 3, 4], new Set(), new Set(), 1);
    expect([...next]).toEqual([4]);
  });

  it("用户点开前面的一轮后，下一轮轮询仍然保持展开", () => {
    const first = reconcileOpenTurns([1, 2, 3], new Set(), new Set(), 1);
    expect([...first]).toEqual([3]);
    const opened = new Set(next0(first, 1));
    const second = reconcileOpenTurns([1, 2, 3], new Set([1, 2, 3]), opened, 1);
    expect([...second].sort((a, b) => a - b)).toEqual([1, 3]);
  });

  it("新的一轮出现时自动展开，前面用户展开过的轮次不受影响", () => {
    const previously = new Set([2, 3]);
    const next = reconcileOpenTurns([1, 2, 3, 4], new Set([1, 2, 3]), previously, 1);
    expect([...next].sort((a, b) => a - b)).toEqual([2, 3, 4]);
  });

  it("最新一轮被用户收起后，不会被轮询重新打开", () => {
    const previously = new Set<number>();
    const next = reconcileOpenTurns([1, 2], new Set([1, 2]), previously, 1);
    expect([...next]).toEqual([]);
  });
});

/** 模拟用户点一下某一轮：在集合里就删，不在就加。 */
function next0(current: ReadonlySet<number>, turn: number): ReadonlySet<number> {
  const next = new Set(current);
  if (next.has(turn)) next.delete(turn);
  else next.add(turn);
  return next;
}
