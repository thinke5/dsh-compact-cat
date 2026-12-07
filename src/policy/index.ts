/**
 * 策略层：把候选映射成判定。
 *
 * 全部纯函数：不依赖宿主、不读时钟、不访问磁盘。
 *
 * MVP 只上三条策略（计划 §4.3）：`error/keep`（分类守卫）、`bash/placeholder`、
 * `noop/keep`（兜底）。后续策略（`read/stale` 等）与 survivor gate 一起在 M6 上，
 * 那时才有第二条 drop 规则。
 */
import { placeholder } from "./placeholder.js";
import type { Candidate } from "./candidate.js";

/**
 * 判定动作。
 *
 * 只包含二期真正产出的动作：`reinject` / `diff` / `summarize` 不进类型
 * （对应范围已砍；类型蔓延是范围膨胀的早期信号）。
 *
 * `drop` / `seal` 已在类型里但 MVP 策略不产出：它们要等 M6 的 survivor gate
 * （第二条 drop 规则上线前必选），先占位是为了让投影层与策略层的类型保持一致，
 * 由 `tests/policy/decision-parity.test.ts` 守住。
 *
 * 与 `src/trajectory/types.ts` 的 `Decision` 同义——投影层不依赖策略层，
 * 所以那里再声明一次（只含动作与理由，不含 `content`）。
 */
export type Decision =
  | { action: "keep"; reason: string }
  | { action: "placeholder"; content: unknown[]; reason: string }
  | { action: "drop"; reason: string }
  | { action: "seal"; text: string; reason: string }
  | { action: "defer"; reason: string };

/** 一条策略的输出。 */
export interface PolicyDecision {
  /** 命中的策略 id；无策略命中时为 `undefined`（对应 `defer`）。 */
  policy?: string;
  decision: Decision;
}

/** 策略版本：判定集合的等价性回归按它对齐。 */
export const POLICY_VERSION = 1;

/** `bash/placeholder` 的最小收益门槛（token）。 */
export const PLACEHOLDER_MIN_TOKENS = 2000;

/** 策略判定所需的上下文。 */
export interface PolicyContext {
  /** 句柄：`cc:<sessionId>:<targetSeq>`。 */
  handle: string;
  /** 工具名。 */
  tool: string;
  /** 候选的 heuristic token（宿主计量）。 */
  tokens: number;
  /** 一条策略判定后是否还要继续（占位必须严格更小，由 guard 兜底）。 */
  placeholderOf: (input: {
    handle: string;
    tool: string;
    turn: number;
    originalTokens: number;
    outcome: Candidate["outcome"];
    text: string;
  }) => unknown[];
}

/** 策略表：按优先级顺序求值，先命中者胜。 */
export interface Policy {
  id: string;
  /** 该策略是否适用；不适用则跳到下一条。 */
  applies(candidate: Candidate, context: PolicyContext): boolean;
  decide(candidate: Candidate, context: PolicyContext): PolicyDecision;
}

/** 候选的纯文本（供占位摘录）。 */
function textOf(candidate: Candidate): string {
  return candidate.content
    .map((block) => {
      if (typeof block !== "object" || block === null) return "";
      const record = block as { type?: unknown; text?: unknown };
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * `error/keep`：任何结构信号判定为失败的结果一律保留。
 *
 * 它是**分类守卫**而不是压缩策略：失败输出往往正是模型下一步要看的
 * （报错信息、堆栈），压掉等于把诊断线索拿走。
 */
export const errorKeep: Policy = {
  id: "error/keep",
  applies: (candidate) => candidate.outcome === "failure",
  decide: () => ({
    policy: "error/keep",
    decision: { action: "keep", reason: "结构信号判定为失败，保留原文供模型诊断" },
  }),
};

/**
 * `bash/placeholder`：成功 / 未知且超过门槛的大输出换成头尾摘录 + 句柄。
 *
 * 不适用的情况：失败（交给 `error/keep`）、token 不够（压了省不下什么，
 * 反而多一次 request series 重建）。
 */
export const bashPlaceholder: Policy = {
  id: "bash/placeholder",
  applies: (candidate, context) =>
    candidate.outcome !== "failure" && context.tokens >= PLACEHOLDER_MIN_TOKENS,
  decide: (candidate, context) => ({
    policy: "bash/placeholder",
    decision: {
      action: "placeholder",
      content: context.placeholderOf({
        handle: context.handle,
        tool: context.tool,
        turn: candidate.turn,
        originalTokens: context.tokens,
        outcome: candidate.outcome,
        text: textOf(candidate),
      }),
      reason: `成功/未知的大输出（${context.tokens} token），换成头尾摘录 + 句柄`,
    },
  }),
};

/** `noop/keep`：兜底保留。 */
export const noopKeep: Policy = {
  id: "noop/keep",
  applies: () => true,
  decide: (candidate, context) => ({
    policy: "noop/keep",
    decision: {
      action: "keep",
      reason:
        context.tokens < PLACEHOLDER_MIN_TOKENS
          ? `低于占位门槛（${context.tokens} < ${PLACEHOLDER_MIN_TOKENS}），保留原文`
          : "无策略命中，保留原文",
    },
  }),
};

/** MVP 策略表（按优先级）。 */
export const POLICIES: readonly Policy[] = [errorKeep, bashPlaceholder, noopKeep];

/** 默认的占位构造器。 */
export const defaultPlaceholder: PolicyContext["placeholderOf"] = (input) => placeholder(input);

/**
 * 对一个候选跑策略表。
 *
 * 无策略命中返回 `defer`（统计为"未覆盖"）——但 MVP 的 `noop/keep` 是全适用的，
 * 所以实际不会走到 `defer`；保留这条分支是为了后续策略表出现"都不适用"时
 * 不至于静默当成 keep。
 */
export function resolvePolicy(
  candidate: Candidate,
  context: Omit<PolicyContext, "placeholderOf"> & { placeholderOf?: PolicyContext["placeholderOf"] },
): PolicyDecision {
  const full: PolicyContext = {
    ...context,
    placeholderOf: context.placeholderOf ?? defaultPlaceholder,
  };
  for (const policy of POLICIES) {
    if (!policy.applies(candidate, full)) continue;
    return policy.decide(candidate, full);
  }
  return { decision: { action: "defer", reason: "无策略适用" } };
}
