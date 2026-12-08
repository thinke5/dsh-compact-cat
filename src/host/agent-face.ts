/**
 * 宿主 agent / session 的最小读面。
 *
 * 只声明插件实际用到的字段，全部可选：宿主版本变化时这里最先需要调整，
 * 而不必改触发层与执行器。所有 `@deepseek-ai/*` 类型都不 import（收敛在 adapter.ts）。
 */

/** 宿主会话的最小读面。 */
export interface SessionFace {
  id?: string;
  header?: { id?: string; cwd?: string };
  /** 已标 `@deprecated`，但官方 pruner 自己仍在用；这里跟着用 + lint-disable。 */
  snapshotEvents?(): readonly unknown[];
  eventAt?(seq: number): { type?: string; seq?: number; data?: unknown } | undefined | null;
  surface?: {
    nodes?: readonly number[];
    contentGeneration?: number;
    replaceGeneration?: number;
  };
  /** 批量写入；`inputs` 是 `[type, data, opts?]` 三元组数组。 */
  append?(inputs: readonly unknown[]): readonly { seq: number }[];
}

/** 宿主 agent 的最小读面。 */
export interface AgentLike {
  session?: SessionFace;
  ctx?: unknown;
  /**
   * 开启一个 marker 轮次（恢复与其它"只写一次就结束"的意图用它）。
   *
   * 宿主的 `followup` 把一条用户消息排进下一轮；返回 false / undefined 表示排不进去
   * （agent 正忙或已停用）。这里**不 await**：调用方只要"意图已排队"。
   */
  followup?(message: unknown): unknown;
}

/** 从 agent 上取会话；形状不对时返回 undefined（不抛）。 */
export function hostSessionOf(agent: AgentLike | undefined): SessionFace | undefined {
  const session = agent?.session;
  if (session === undefined || session === null) return undefined;
  return session;
}
