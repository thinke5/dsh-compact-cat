/**
 * 策略层：把候选映射成判定。
 *
 * 全部纯函数：不依赖宿主、不读时钟、不访问磁盘。
 *
 * MVP 只上三条策略（计划 §4.3）：`error/keep`（分类守卫）、`bash/placeholder`、
 * `noop/keep`（兜底）。需要跨候选上下文的策略（`read/stale` 等）在
 * `cross-candidate.ts`，它们必须过 survivor gate —— 那时才有第二条 drop 规则。
 */
import { placeholder } from "./placeholder.js";
import type { Candidate } from "./candidate.js";

/**
 * 判定动作。
 *
 * 只包含二期真正产出的动作：`reinject` / `diff` / `summarize` 不进类型
 * （对应范围已砍；类型蔓延是范围膨胀的早期信号）。
 *
 * `drop` / `seal` 已在类型里但单候选策略不产出：它们由 `cross-candidate.ts` 的
 * 跨候选策略产出，且必须过 survivor gate（第二条 drop 规则上线前必选）。
 * 先占位是为了让投影层与策略层的类型保持一致，由
 * `tests/policy/decision-parity.test.ts` 守住。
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
/**
 * 一次 pass 内的共享上下文（**每 pass 一份**，与候选无关）。
 *
 * 与「每候选」的字段（`handle` / `tool` / `tokens` / `args`）分开声明，是为了让
 * "把全局值当成某条候选的值"这种错误在类型上就写不出来——跨候选策略的
 * `decide()` 需要构造占位，占位的句柄必须指**它自己**那条候选。
 */
export interface PassContext {
  /** 一条策略判定后是否还要继续（占位必须严格更小，由 guard 兜底）。 */
  placeholderOf: (input: {
    handle: string;
    tool: string;
    turn: number;
    originalTokens: number;
    outcome: Candidate["outcome"];
    text: string;
  }) => unknown[];
  /**
   * 全部候选（按 seq 升序）：跨规则策略要看"之后有没有写入""有没有字节相同的副本"。
   *
   * 跨候选策略（`cross-candidate.ts`）都依赖它；单候选策略不需要，传 undefined 也能跑。
   */
  all?: readonly Candidate[];
  /**
   * 同一路径在此之后是否有**成功**写入（`read/stale` 用）。
   *
   * 由调用方预计算：策略层不该自己解析调用序列（那是执行器的事）。
   */
  pathWrittenAfter?: (path: string, afterSeq: number) => boolean;
}

/** 策略判定的上下文：每候选字段 + 每 pass 共享字段。 */
export interface PolicyContext extends PassContext {
  /** 句柄：`cc:<sessionId>:<targetSeq>`。 */
  handle: string;
  /** 工具名。 */
  tool: string;
  /** 候选的 heuristic token（宿主计量）。 */
  tokens: number;
  /** 该候选的调用参数（`tool/call` 的 `arguments`）；跨规则策略要用。 */
  args?: unknown;
}

/**
 * 策略适用的工具。
 *
 * `"*"` 表示不限工具（分类守卫与兜底）。这是**能力声明**，供面板列出
 * "这个工具可能被哪些策略处理"（`catalog.ts` 的 `policiesForTool`）。
 *
 * 与 `applies()` 的关系：`applies()` 是权威判定，`tools` 是它的可见投影。
 * 两者可能比 `tools` 更细（例如 `bash/placeholder` 在 `applies()` 里还看 token），
 * 所以 `tools` 只放宽不放宽语义 —— 声明了某工具就必须可能对该工具命中，
 * 这一致性由 `tests/policy/catalog.test.ts` 守住。
 */
export const ALL_TOOLS = "*";

/** 策略表：按优先级顺序求值，先命中者胜。 */
export interface Policy {
  id: string;
  /** 适用工具名单；缺省按 `ALL_TOOLS` 处理（老策略不必立刻补）。 */
  tools?: readonly string[];
  /**
   * 修改类（`drop` / `seal`）或需要跨候选上下文：必须过 survivor gate。
   *
   * 缺省 `false`；`read/stale` 例外——它产出 `placeholder` 但要看别的候选，
   * 所以在 `cross-candidate.ts` 里另外声明 `exemptFromGate`。
   */
  cross?: boolean;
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
  // 分类守卫：任何工具都可能产出失败输出，所以不限工具。
  tools: [ALL_TOOLS],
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
 * 反而多一次 request series 重建）、**不是 bash**。
 *
 * `tools: ["bash"]` 是给面板看的元数据，**不参与判定**——`applies()` 必须自己查
 * 工具名。漏了这一句，`read` / `grep` 的大输出也会被按 bash 的口径压成占位，
 * 而占位正文写的是"bash 输出"，面板上却只列给 bash。
 */
export const bashPlaceholder: Policy = {
  id: "bash/placeholder",
  tools: ["bash"],
  applies: (candidate, context) =>
    candidate.tool === "bash" &&
    candidate.outcome !== "failure" &&
    context.tokens >= PLACEHOLDER_MIN_TOKENS,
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
  tools: [ALL_TOOLS],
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

/**
 * MVP 策略表（按优先级）。
 *
 * 跨候选策略不在这个默认表里：它们需要 `all` / `pathWrittenAfter` 上下文，
 * 且要过 survivor gate（见 `gated-plan.ts`）。保持单候选路径的判定集合不变，
 * 等价性回归才有稳定基线。
 */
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
