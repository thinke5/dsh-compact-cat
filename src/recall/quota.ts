/**
 * `recall` 额度：三层硬上限，计数持久化，丢失时 **fail-closed**。
 *
 * 为什么必须 fail-closed：`recall` 返回的是**不可信原文**，是明确的注入放大面。
 * 额度计数丢失时如果 fail-open（当作没消耗），模型可以无限次把原文拉回上下文，
 * 既撑爆窗口又把"压缩"变成摆设。
 *
 * 纯逻辑：不依赖宿主、不读时钟。计数由调用方读写（账本 append-only 天然可恢复）。
 */

/** 额度配置。 */
export interface QuotaConfig {
  /** 单次返回的 token 上限。 */
  maxTokensPerCall: number;
  /** 每轮总额上限。 */
  maxTokensPerTurn: number;
  /** 窗口比例上限：`contextWindow * maxWindowRatio`。 */
  maxWindowRatio: number;
}

export const QUOTA_DEFAULTS: Readonly<QuotaConfig> = Object.freeze({
  maxTokensPerCall: 20_000,
  maxTokensPerTurn: 60_000,
  maxWindowRatio: 0.08,
});

/** 一轮已消耗的额度。 */
export interface QuotaUsage {
  /** 已消耗的 token 合计。 */
  used: number;
  /** 本轮已调用次数。 */
  calls: number;
}

/** 额度判定结果。 */
export type QuotaVerdict =
  | { ok: true; allowed: number }
  | { ok: false; reason: "call-limit" | "turn-limit" | "window-limit" | "unknown" };

/** 生效额度：绝对上限与比例上限取小；窗口未知时比例上限不生效。 */
export function effectiveLimit(config: QuotaConfig, contextWindow: number | undefined): number {
  if (contextWindow === undefined || contextWindow <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor(contextWindow * config.maxWindowRatio);
}

/**
 * 判定一次 `recall` 能返回多少 token。
 *
 * `wanted` 是这次想返回的原文 token；返回 `allowed` 是实际允许的上限
 * （调用方据此截断，而不是整次拒绝——能返回一部分比什么都不返回有用）。
 */
export function checkQuota(
  config: QuotaConfig,
  usage: QuotaUsage,
  wanted: number,
  contextWindow: number | undefined,
): QuotaVerdict {
  const windowLimit = effectiveLimit(config, contextWindow);
  if (!Number.isFinite(windowLimit)) return { ok: false, reason: "unknown" };

  const callLeft = config.maxTokensPerCall - usage.used;
  const turnLeft = config.maxTokensPerTurn - usage.used;
  const windowLeft = windowLimit - usage.used;

  const left = Math.min(callLeft, turnLeft, windowLeft);
  if (left <= 0) {
    // 区分是哪一层卡住，便于诊断与 UI 说明。
    if (callLeft <= 0) return { ok: false, reason: "call-limit" };
    if (turnLeft <= 0) return { ok: false, reason: "turn-limit" };
    return { ok: false, reason: "window-limit" };
  }
  return { ok: true, allowed: Math.min(left, wanted) };
}

/** 累加一次消耗。 */
export function charge(usage: QuotaUsage, tokens: number): QuotaUsage {
  return { used: usage.used + Math.max(0, tokens), calls: usage.calls + 1 };
}

/** 新一轮的初始额度。 */
export function freshUsage(): QuotaUsage {
  return { used: 0, calls: 0 };
}

/** 额度拒绝的中文说明（UI 与诊断共用）。 */
export const QUOTA_LABELS: Readonly<Record<Exclude<QuotaVerdict, { ok: true }>["reason"], string>> =
  Object.freeze({
    "call-limit": "单次返回额度已用尽",
    "turn-limit": "本轮总额度已用尽",
    "window-limit": "已达上下文窗口比例上限",
    unknown: "上下文窗口未知，额度无法判定（fail-closed）",
  });
