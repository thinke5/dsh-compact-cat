/**
 * 所有上游 DSH 依赖都收敛在这里，其它文件不出现 DSH 包名。
 * 上游版本变化时只需要改这一个文件。
 */
export const STOCK_ENGINE = "@deepseek-ai/dsh-compaction-basic";

export const loadCompactionBasic = (): Promise<any> => import("@deepseek-ai/dsh-compaction-basic");

/** 官方设置界面读的是 schemastery schema，构造器同样从这里取。 */
export const loadSchema = (): Promise<any> => import("@deepseek-ai/schemastery");

/** 会话事件与序号类型。 */
export type { Session, SessionEvent, SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session } from "@deepseek-ai/dsh-session";

/** 占用测量：有 tokenMeter 时用宿主计量，没有时退回字符估算。 */
export type TokenMeterLike = {
  measure(session: Session): { nodes: readonly { seq: number; tokens: number }[] };
};

/** 宿主上下文上读取 tokenMeter 的键。 */
export function tokenMeterOf(ctx: any): TokenMeterLike | undefined {
  const meter = ctx?.tokenMeter;
  return meter && typeof meter.measure === "function" ? (meter as TokenMeterLike) : undefined;
}
