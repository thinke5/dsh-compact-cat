/**
 * 轮次开合的对账：把上一轮的展开集合，按“新轮次用默认规则、已见轮次保留用户选择”
 * 推出这一轮的展开集合。纯函数，视图只负责把结果放进 state。
 */

/** 默认展开最新的 `keep` 轮。 */
export function defaultOpenTurns(turns: readonly number[], keep: number): ReadonlySet<number> {
  return new Set(turns.slice(Math.max(0, turns.length - keep)));
}

/**
 * @param turns   这一轮快照里的轮次号（升序）
 * @param seen    上一轮快照里已经出现过的轮次号
 * @param current 用户当前的展开集合
 * @param keep    默认展开最新几轮
 */
export function reconcileOpenTurns(
  turns: readonly number[],
  seen: ReadonlySet<number>,
  current: ReadonlySet<number>,
  keep: number,
): ReadonlySet<number> {
  const fallback = defaultOpenTurns(turns, keep);
  const next = new Set<number>();
  for (const turn of turns) {
    if (seen.has(turn) ? current.has(turn) : fallback.has(turn)) next.add(turn);
  }
  return next;
}
