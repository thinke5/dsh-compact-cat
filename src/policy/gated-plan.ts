/**
 * 出计划并过 survivor gate：跑跨候选策略 → 截断 → gate。
 *
 * 顺序很重要（计划 §4.4）：gate 必须在 `maxEditsPerPass` 截断**之后**再跑——
 * 截断可能把某内容的幸存者截掉，截断前跑 gate 会放过"幸存者已不在计划里"的情况。
 *
 * 取消项落到独立终态 `gate-cancelled`：**不进 `defer` 统计、不进任何后续裁决**
 * （否则会与裁决兜底形成活锁：取消 → 兜底 → 又想删 → 又取消）。
 *
 * 纯函数：不依赖宿主、不读时钟。
 */
import { type Decision, type PolicyContext, type PassContext } from "./index.js";
import { placeholder } from "./placeholder.js";
import { CROSS_CANDIDATE_POLICIES } from "./cross-candidate.js";
import { survivorGate, type GatedEdit, type GateVerdict } from "./survivor-gate.js";
import type { Candidate } from "./candidate.js";
import type { Identity } from "./identity.js";

/** 一条过完 gate 的决策。 */
export interface GatedDecision {
  seq: number;
  policy: string;
  decision: Decision;
  identity?: Identity;
  exemptFromGate?: boolean;
  survivorSeq?: number;
}

/** 编排结果。 */
export interface GatedPlan {
  /** 通过 gate 的决策（含 keep / placeholder / drop / seal）。 */
  kept: GatedDecision[];
  /** 被 gate 取消的决策（独立终态，不进 defer）。 */
  cancelled: { decision: GatedDecision; verdict: GateVerdict }[];
}

/** 出计划需要的上下文。 */
export interface GatedPlanContext extends Omit<PassContext, "placeholderOf"> {
  /** 缺省用 `placeholder()`：跨候选策略自己也会构造占位（`read/stale`）。 */
  placeholderOf?: PassContext["placeholderOf"];
  /** 单次 pass 的写入上限（截断用）。 */
  maxEditsPerPass: number;
  /**
   * 每条候选的句柄与 token（宿主计量）。
   *
   * **必须按候选提供**：跨候选策略的 `decide()` 会用它们构造占位。早先版本由调用方
   * 在 context 里塞一个全局 `handle` / `tokens`，等于让每条占位都写同一个句柄、都声称
   * 同样的 token 数——面板上看起来是真值，实际是伪造的。
   *
   * 缺少时退回 `cc:<seq>` 与 0，并**只影响占位文本**，不影响判定（判定不看它们）。
   */
  handleOf?: (seq: number) => string;
  tokensOf?: (seq: number) => number;
  /**
   * 保留窗口内（因而不是候选）但仍在 surface 上的节点内容。
   *
   * ⚠️ 必须提供：gate 靠它们判断"删掉其余后还有没有活副本留下"。
   * 只喂候选会让 gate 以为整类内容都要被删，把全部取消——
   * 保留窗口里的那份明明还在模型可见上下文里。
   */
  liveCopies?: readonly { seq: number; content: unknown[] }[];
}

/**
 * 跑跨候选策略并过 gate。
 *
 * `candidates` 必须按 seq 升序（策略靠 seq 先后判"更早/更晚"）。
 */
export function planWithGate(
  candidates: readonly Candidate[],
  context: GatedPlanContext,
): GatedPlan {
  const placeholderOf = context.placeholderOf ?? defaultPlaceholderOf;
  const handleOf = context.handleOf ?? ((seq: number) => `cc:${seq}`);
  const tokensOf = context.tokensOf ?? (() => 0);

  /** 每条候选一份上下文：`handle` / `tool` / `tokens` 都取**它自己**的值。 */
  const contextOf = (candidate: Candidate): PolicyContext => ({
    ...context,
    all: candidates,
    placeholderOf,
    handle: handleOf(candidate.seq),
    tool: candidate.tool,
    tokens: tokensOf(candidate.seq),
    args: candidate.args,
  });

  const decided: GatedDecision[] = [];
  for (const candidate of candidates) {
    const full = contextOf(candidate);
    for (const policy of CROSS_CANDIDATE_POLICIES) {
      if (!policy.applies(candidate, full)) continue;
      const out = policy.decide(candidate, full);
      const identityOf = (policy as { identityOf?: (c: Candidate) => Identity | undefined }).identityOf;
      const survivorOf = (
        policy as { survivorOf?: (c: Candidate, all: readonly Candidate[]) => number | undefined }
      ).survivorOf;
      decided.push({
        seq: candidate.seq,
        policy: out.policy ?? policy.id,
        decision: out.decision,
        ...(identityOf === undefined ? {} : { identity: identityOf(candidate) }),
        ...((policy as { exemptFromGate?: boolean }).exemptFromGate === true
          ? { exemptFromGate: true }
          : {}),
        ...(survivorOf === undefined ? {} : { survivorSeq: survivorOf(candidate, candidates) }),
      });
      break;
    }
  }

  // ── 截断：按净收益从大到小留，收益相同按 seq 从后往前（尾部优先）──────
  const destructive = decided.filter(
    (d) => d.decision.action === "drop" || d.decision.action === "seal",
  );
  const truncated = destructive
    .slice()
    .sort((a, b) => b.seq - a.seq)
    .slice(0, Math.max(0, context.maxEditsPerPass));
  const truncatedSet = new Set(truncated.map((d) => d.seq));

  // ── gate：截断之后跑 ────────────────────────────────────────────
  //
  // ⚠️ 未命中任何策略的候选**也要喂给 gate**（作为 keep）：
  // 它们是同 identity 内的活副本，gate 靠它们判断"删掉其余后还有没有东西留下"。
  // 只喂 `decided` 会让 gate 以为整类内容都要被删，于是把全部取消——白跑一遍。
  const decidedSeqs = new Set(decided.map((d) => d.seq));
  /** 取一个内容块数组在 `decided` 里已有的同类 identity（没有就现算一个）。 */
  const identityFor = (content: unknown[]): Identity | undefined => {
    const key = fingerprintOf(content);
    const known = decided.find(
      (d) => d.identity?.kind === "content-hash" && d.identity.key === key,
    );
    return known?.identity ?? { kind: "content-hash", key };
  };
  const bystanders: GatedEdit[] = [
    // ① 未命中策略的候选：它们是活副本。
    ...candidates
      .filter((c) => !decidedSeqs.has(c.seq))
      .map((c) => ({
        seq: c.seq,
        policy: "noop/keep",
        decision: { action: "keep", reason: "未命中策略，作为活副本参与 gate" },
        ...(identityFor(c.content) === undefined ? {} : { identity: identityFor(c.content) }),
      }) satisfies GatedEdit),
    // ② 保留窗口内的 surface 节点：也是活副本，gate 必须看得见。
    ...(context.liveCopies ?? []).map((live) => ({
      seq: live.seq,
      policy: "noop/keep",
      decision: { action: "keep", reason: "保留窗口内，仍是活副本" },
      ...(identityFor(live.content) === undefined ? {} : { identity: identityFor(live.content) }),
    }) satisfies GatedEdit),
  ];

  const gated: GatedEdit[] = [
    ...decided.map((d): GatedEdit => ({
      seq: d.seq,
      policy: d.policy,
      // 被截断掉的破坏性决策视为"不在计划里"：它们不会真的删内容。
      decision: truncatedSet.has(d.seq)
        ? d.decision
        : { action: "keep", reason: "超出 maxEditsPerPass" },
      ...(d.identity === undefined ? {} : { identity: d.identity }),
      ...(d.exemptFromGate === true ? { exemptFromGate: true } : {}),
      ...(d.survivorSeq === undefined ? {} : { survivorSeq: d.survivorSeq }),
    })),
    ...bystanders,
  ];

  const verdicts = survivorGate(gated);
  const kept: GatedDecision[] = [];
  const cancelled: { decision: GatedDecision; verdict: GateVerdict }[] = [];
  for (const decision of decided) {
    if (!truncatedSet.has(decision.seq)) {
      // 被截断掉的破坏性决策**不进结果**：调用方拿到 `kept` 就会去执行，
      // 把 drop 带出去等于让它删掉本轮不该删的内容。
      // 非破坏性决策（placeholder）不受截断影响，照常返回。
      if (decision.decision.action !== "drop" && decision.decision.action !== "seal") {
        kept.push(decision);
      }
      continue;
    }
    const verdict = verdicts.get(decision.seq) ?? { action: "pass" as const };
    if (verdict.action === "gate-cancelled") cancelled.push({ decision, verdict });
    else kept.push(decision);
  }
  return { kept, cancelled };
}

/** 内容块数组的同步指纹（与 `cross-candidate.ts` 的 `fingerprint` 同口径）。 */
function fingerprintOf(content: unknown): string {
  return JSON.stringify(content);
}

/** 默认占位构造（与 `policy/index.ts` 的 `defaultPlaceholder` 同一个函数）。 */
const defaultPlaceholderOf: PassContext["placeholderOf"] = (input) => placeholder(input);

export { survivorGate };
