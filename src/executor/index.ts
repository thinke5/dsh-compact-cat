/**
 * 执行器：一次 pass 的计划 → 账本 `prepared` → 批量 append → `flush` → 账本 `applied`。
 *
 * 宿主能力全部通过 `ExecutorDeps` 注入，所以可以脱离 DSH 单测
 * （夹具会话上能压能恢复、重复执行幂等、批量失败零写入）。
 *
 * 纪律（来自 M0 实测）：
 * - **必须批量 append**：`session.append(inputs)` 先全量校验再入日志，任一候选不合法
 *   就在改日志之前抛错 ⇒ 真正的全有或全无。逐条 append 第 3 条失败时前两条已落盘，
 *   append-only 无法回滚（官方 pruner 就是逐条写的，它自述"earlier replacements remain durable"）。
 * - **`append` 不做 V4 关系层校验**：轮次开关 / prune span / 受保护头它都不管，
 *   损坏要到下次重载才暴露 ⇒ 那三项由 guard 自己实现（`src/guard`）。
 * - **`turn-stopping` / `pre-step` 没有 per-listener containment**：这里抛错会让整轮
 *   以 error 结束 ⇒ 执行器内部把 append 与 flush 的异常都转成返回值，**绝不冒泡**。
 * - **`flush` 的三种结果**：`true` = 至少一个持久化监听器参与且成功；`false` =
 *   没有持久化监听器（**不能当已应用**）；抛错 = 某个监听器失败。抛错也要吞掉。
 */
import { hashContent, makeHandle } from "../ledger/hash.js";
import { recordKey, type CompactionRecord, type LedgerState } from "../ledger/record.js";
import type { Ledger } from "../ledger/store.js";
import type { PlannedEdit } from "../guard/index.js";

/** 一次写入的最终结果。 */
export type EditOutcome = "applied" | "abandoned" | "unknown";

export interface EditResult {
  seq: number;
  handle: string;
  outcome: EditOutcome;
  record: CompactionRecord;
  reason?: string;
}

export interface PassResult {
  /** 是否真的写入了日志。 */
  landed: boolean;
  edits: EditResult[];
  /** 失败原因（append / flush / 账本）；`landed` 为 true 时为空。 */
  reason?: string;
}

/** 宿主能力注入。 */
export interface ExecutorDeps {
  sessionId: string;
  ledger: Ledger;
  /** 批量写入：宿主 `session.append(inputs)`。返回各事件的 seq（按入参顺序）。 */
  append(inputs: readonly unknown[]): readonly { seq: number }[];
  /** 宿主 `ctx.sessions.flush(session)`。抛错由执行器吞掉。 */
  flush(): Promise<boolean>;
  /** 当前 `surface.contentGeneration`（fence 用）。 */
  generation(): number;
}

export interface ExecuteOptions {
  /** 策略版本（写进账本）。 */
  policyVersion: number;
  /** 当前轮次号。 */
  turn: number;
  /**
   * 账本动作：默认 `placeholder`。
   *
   * `drop` / `seal` 的写入协议与 `placeholder` 完全相同（都是 prune + replace），
   * 区别只在 content 与记账动作 —— 所以由调用方按决策传入。
   */
  action?: CompactionRecord["action"];
}

/**
 * 把计划变成宿主 append 的入参。
 *
 * 顺序：按 surface 位置**从后往前**（§4.6：靠前的小收益编辑一律放弃，
 * 且从后往前写不会让前面节点的 position 变化影响已算好的 span）。
 * 每对是 `compaction/prune` + `tool/result`（replace），**必须相邻**
 * （O9：token-meter 的 armed claim 会被任何中间事件破坏，缺 claim 按 0 delta 静默漂移）。
 */
export function buildAppendInputs(
  edits: readonly PlannedEdit[],
  surface: readonly number[],
): unknown[] {
  const order = new Map<number, number>();
  surface.forEach((seq, index) => order.set(seq, index));
  const sorted = [...edits].sort(
    (a, b) => (order.get(b.seq) ?? -1) - (order.get(a.seq) ?? -1),
  );
  const inputs: unknown[] = [];
  for (const edit of sorted) {
    const originalMessage =
      typeof edit.originalData.message === "object" && edit.originalData.message !== null
        ? (edit.originalData.message as Record<string, unknown>)
        : {};
    inputs.push([
      "compaction/prune",
      {
        shadowedRange: { start: edit.seq, end: edit.seq },
        shadowedSeqs: [edit.seq],
        // shadow-price 协议必须用 heuristic 口径（§4.6：与 O(1) 投影折叠保持一致）。
        shadowedTokenCount: edit.originalTokens,
      },
    ]);
    inputs.push([
      "tool/result",
      // 宿主要求除 message.content 外 data 深度相等：带上原 data，只换 content。
      { ...edit.originalData, message: { ...originalMessage, content: edit.placeholderContent } },
      {
        surfaceOp: { op: "replace", startSeq: edit.seq, endSeq: edit.seq },
        sourceEventSeqs: [edit.seq],
      },
    ]);
  }
  return inputs;
}

/**
 * 执行一次 pass。
 *
 * 步骤：① 每条编辑写账本 `prepared`（append 之前）；② 一次批量 append；
 * ③ 一次 flush；④ 按结果写账本终态。
 *
 * 账本先写 `prepared` 是为了让崩溃后能对账：宿主没有"某次 append 是否落盘"的查询
 * API，唯一真相是日志，启动时按 `replaceSeq` 重扫。
 */
export async function executePass(
  edits: readonly PlannedEdit[],
  deps: ExecutorDeps,
  options: ExecuteOptions,
): Promise<PassResult> {
  if (edits.length === 0) return { landed: false, edits: [], reason: "没有可写入的编辑" };

  const generation = deps.generation();
  const prepared: { edit: PlannedEdit; record: CompactionRecord }[] = [];

  // ── ① 账本 prepared（append 之前）────────────────────────────
  for (const edit of edits) {
    const originalHash = await hashContent(edit.originalContent);
    const id = await recordKey({
      sessionId: deps.sessionId,
      targetSeq: edit.seq,
      replaceSeq: undefined,
      generation,
      policyId: edit.policy,
      policyVersion: options.policyVersion,
      originalHash,
    });
    const record: CompactionRecord = {
      id,
      handle: makeHandle(deps.sessionId, edit.seq),
      sessionId: deps.sessionId,
      targetSeq: edit.seq,
      policy: { id: edit.policy, version: options.policyVersion },
      action: options.action ?? "placeholder",
      originalHash,
      hashVersion: 1,
      originalTokens: edit.originalTokens,
      replacedTokens: edit.placeholderTokens,
      turn: options.turn,
      generation,
      state: "prepared",
      at: new Date().toISOString(),
    };
    try {
      await deps.ledger.append(deps.sessionId, record);
    } catch (error) {
      // 账本不可写 ⇒ refusing：绝不触碰 transcript。
      return {
        landed: false,
        edits: [],
        reason: `账本不可写，拒绝压缩：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    prepared.push({ edit, record });
  }

  // ── ② 一次批量 append ─────────────────────────────────────────
  const surface = edits.map((edit) => edit.seq);
  const inputs = buildAppendInputs(edits, surface);
  let seqs: readonly { seq: number }[];
  try {
    seqs = deps.append(inputs);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // 批量 append 抛错 ⇒ 零写入（已实测），全部记 abandoned。
    const results: EditResult[] = [];
    for (const { edit, record } of prepared) {
      const next = await settle(deps, record, "abandoned");
      results.push({ seq: edit.seq, handle: record.handle, outcome: "abandoned", record: next, reason });
    }
    return { landed: false, edits: results, reason };
  }

  // replace 事件是每对的第二条：seq = pruneSeq + 1。
  const replaceSeqOf = new Map<number, number>();
  for (let index = 0; index < seqs.length; index += 2) {
    const edit = prepared[index / 2];
    const replace = seqs[index + 1];
    if (edit !== undefined && replace !== undefined) replaceSeqOf.set(edit.edit.seq, replace.seq);
  }

  // ── ③ 一次 flush（异常必须吞掉）──────────────────────────────
  let flushed: boolean | undefined;
  let flushError: string | undefined;
  try {
    flushed = await deps.flush();
  } catch (error) {
    flushError = error instanceof Error ? error.message : String(error);
  }

  // ── ④ 账本终态 ───────────────────────────────────────────────
  // flush 抛错或返回 false ⇒ 不能当已应用；但事件已在日志里，
  // 所以记 unknown（下次启动对账时按 replaceSeq 重扫日志再定论）。
  const results: EditResult[] = [];
  for (const { edit, record } of prepared) {
    const state: LedgerState = flushError !== undefined || flushed === false ? "unknown" : "applied";
    const withSeq: CompactionRecord = {
      ...record,
      ...(replaceSeqOf.has(edit.seq) ? { replaceSeq: replaceSeqOf.get(edit.seq) } : {}),
    };
    const next = await settle(deps, withSeq, state);
    results.push({
      seq: edit.seq,
      handle: record.handle,
      // 这一分支只可能是 applied 或 unknown（abandoned 只在 append 抛错时出现）。
      outcome: state === "applied" ? "applied" : "unknown",
      record: next,
      ...(flushError === undefined ? {} : { reason: `flush 失败：${flushError}` }),
    });
  }

  return { landed: true, edits: results };
}

/** 写一条终态记录；账本此时不可写只影响记录，不影响已落盘的事件。 */
async function settle(
  deps: ExecutorDeps,
  record: CompactionRecord,
  state: LedgerState,
): Promise<CompactionRecord> {
  const next: CompactionRecord = { ...record, state, at: new Date().toISOString() };
  try {
    await deps.ledger.append(deps.sessionId, next);
  } catch {
    // 终态写不进去：下次启动对账会按 prepared 重新判定，不丢真相。
  }
  return next;
}
