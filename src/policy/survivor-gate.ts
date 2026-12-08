/**
 * survivor gate：跨规则检查，取消任何会让某内容失去最后一份活副本的删除。
 *
 * **只取消、不修补**（计划 §4.4）：取消项落到独立终态 `gate-cancelled`，
 * 不进 `defer` 统计、不进任何后续裁决——否则会与裁决兜底形成活锁
 * （取消 → 兜底裁决 → 又想删 → 又取消）。
 *
 * 两条取消规则：
 * 1. **无幸存者**：某 identity 类内的删除数 ≥ 该类的存活份数 ⇒ 全部取消；
 * 2. **幸存者被删**：某条删除指定的幸存者（survivor）本身也在本计划里被删 ⇒ 取消。
 *
 * `exemptFromGate` 的策略按设计丢弃旧版本（如 `read/stale`），不参与 gate。
 *
 * 纯函数：不依赖宿主、不读时钟。
 */
import { sameIdentity, type Identity } from "./identity.js";
import type { Decision } from "./index.js";

/** 一条待 gate 的决策。 */
export interface GatedEdit {
  /** 目标节点 seq。 */
  seq: number;
  /** 命中策略 id。 */
  policy: string;
  /** 判定动作。 */
  decision: Decision;
  /** 这条内容的 identity；无 identity ⇒ 不参与 gate（保守：不做跨规则判断）。 */
  identity?: Identity;
  /** 该策略是否豁免 gate（按设计丢弃旧版本）。 */
  exemptFromGate?: boolean;
  /** 指定的幸存者 seq（`read/reread` 的新份）；被删则本条取消。 */
  survivorSeq?: number;
}

/** gate 的结论。 */
export type GateVerdict =
  | { action: "pass" }
  /** 被取消：独立终态，不进 defer、不进后续裁决。 */
  | { action: "gate-cancelled"; reason: string };

/** 会让内容从模型可见上下文里消失的动作。 */
function isDestructive(decision: Decision): boolean {
  return decision.action === "drop" || decision.action === "seal";
}

/**
 * identity 的分组键。
 *
 * 用 JSON 数组而不是 NUL 拼接：NUL 是合法的 map key，
 * 但会让整个源文件被当成二进制（`file(1)` 判 data、
 * `read` 与编辑器拒绝按文本读取）。
 */
function identityKey(identity: Identity): string {
  return JSON.stringify([identity.kind, identity.key]);
}

/**
 * 跑 survivor gate。
 *
 * 必须在 `maxEditsPerPass` 截断**之后**再跑：截断可能把某内容的幸存者截掉，
 * 截断前跑 gate 会放过这种"幸存者已不在计划里"的情况。
 */
export function survivorGate(edits: readonly GatedEdit[]): Map<number, GateVerdict> {
  const verdicts = new Map<number, GateVerdict>();

  // 被删 / 被封存的节点集合（含豁免的：豁免只表示"不取消它"，它仍然会让内容消失）。
  const destroyed = new Set<number>();
  for (const edit of edits) {
    if (isDestructive(edit.decision)) destroyed.add(edit.seq);
  }

  // 按 identity 类分组：只统计参与 gate 的（同 identity 且不豁免）。
  const byIdentity = new Map<string, GatedEdit[]>();
  for (const edit of edits) {
    if (edit.identity === undefined || edit.exemptFromGate === true) continue;
    const key = identityKey(edit.identity);
    const list = byIdentity.get(key) ?? [];
    list.push(edit);
    byIdentity.set(key, list);
  }

  for (const edit of edits) {
    if (!isDestructive(edit.decision)) {
      verdicts.set(edit.seq, { action: "pass" });
      continue;
    }

    // ── 规则 2：指定的幸存者本身被删 ──────────────────────────
    if (edit.survivorSeq !== undefined && destroyed.has(edit.survivorSeq)) {
      verdicts.set(edit.seq, {
        action: "gate-cancelled",
        reason: `指定的幸存者 #${edit.survivorSeq} 也在本计划里被删`,
      });
      continue;
    }

    // ── 规则 1：同 identity 类内没有活副本留下 ────────────────
    if (edit.identity === undefined || edit.exemptFromGate === true) {
      // 无 identity 或豁免：不做跨规则判断（保守），直接放行。
      verdicts.set(edit.seq, { action: "pass" });
      continue;
    }
    const group = byIdentity.get(identityKey(edit.identity)) ?? [];
    const survivors = group.filter((other) => !isDestructive(other.decision));
    if (survivors.length === 0) {
      verdicts.set(edit.seq, {
        action: "gate-cancelled",
        reason: `同 identity（${edit.identity.kind}）内没有留下活副本`,
      });
      continue;
    }
    verdicts.set(edit.seq, { action: "pass" });
  }

  return verdicts;
}

/**
 * gate 取消项的终态标记。
 *
 * 必须是**独立终态**，不能复用 `defer`：defer 会进"未覆盖候选"统计并可能被
 * 后续裁决重新捡起来，形成活锁。
 */
export const GATE_CANCELLED = "gate-cancelled" as const;

/** 一条 verdict 是取消时返回原因，否则返回空串（诊断与测试共用一处口径）。 */
export function cancelledReason(verdict: GateVerdict): string {
  return verdict.action === GATE_CANCELLED ? verdict.reason : "";
}

/** 判断两个 identity 是否同类同键（供调用方组装分组）。 */
export { sameIdentity };
