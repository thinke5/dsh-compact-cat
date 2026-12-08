/**
 * 恢复：把被压缩的原文写回模型可见上下文。
 *
 * **必须走 marker turn**：非 append 的 `tool/result` 只在轮次仍打开时合法
 * （V4 `requireTurn`），而 UI 的恢复按钮随时可点。直接写会让会话下次重载被判损坏
 * （`SessionPersistenceCorruptionError`，整个会话打不开）。
 *
 * marker turn 的序列（S2 实测通过重载校验）：
 * ```
 * agent.followup(marker)
 *   → agent/inbox/spliced { inserted: [marker] }   // 不进 transcript
 *   → turn/start { turn: nextTurn }
 *   → agent/inbox/spliced { removedCount: 1 }
 *   → [pre-step waterfall —— 我们的 prune + replace 落在这里]
 *   → pre-step 返回 { kind: 'reject' }
 *   → turn/end { reason: { kind: 'blocked' } }
 * ```
 *
 * 三条硬约束（S2 实测）：
 * 1. marker 消息必须带**非 `plugin` 的 producer-owned `source.kind`**
 *    （V4 对 `agent/inbox/spliced.inserted` 同样强制）。
 * 2. `turn/start.turn` 必须等于日志推算出的 `nextTurn`（不能自己维护计数器）。
 * 3. marker turn **永不写 `compaction/start`/`end`**（prune 不设置 `this.compaction`，
 *    因此不会让随后的 `turn/end` 触发 `crosses an open compaction`）。
 */
import { hashContent } from "../ledger/hash.js";
import type { CompactionRecord } from "../ledger/record.js";

/**
 * marker 消息的固定形状。
 *
 * `source.kind` 必须是宿主认识的 producer-owned 值；用 `agent-message` + `relay`
 * （真实日志里出现过的形态）。文本压到最短——它会**永久留在日志里**。
 */
export function markerMessage(handle: string): {
  role: "user";
  content: { type: "text"; text: string }[];
  id: string;
  source: { kind: "agent-message"; form: "relay"; senderSessionId: string };
} {
  return {
    role: "user",
    content: [{ type: "text", text: `[compact-cat] restore ${handle}` }],
    id: `compact-cat-restore-${handle}`,
    source: { kind: "agent-message", form: "relay", senderSessionId: "compact-cat-marker" },
  };
}

/**
 * 从日志推算下一个 turn 号。
 *
 * V4 要求 `turn/start.turn === nextTurn`（`relationships.ts` L277–282）。
 * 不能自己维护计数器：宿主压缩、resume 补的 closers 都会改变它。
 */
export function nextTurnOf(events: readonly { type: string; data?: Record<string, unknown> }[]): number {
  let next = 1;
  for (const event of events) {
    if (event.type !== "turn/start") continue;
    const turn = event.data?.turn;
    if (typeof turn === "number" && Number.isInteger(turn) && turn >= next) next = turn + 1;
  }
  return next;
}

/** 恢复所需的宿主能力。 */
export interface RestoreDeps {
  sessionId: string;
  /** 完整事件序列（用于推算 nextTurn 与校验目标）。 */
  events(): readonly { type: string; seq: number; surfaceOp?: unknown; sourceEventSeqs?: unknown; data?: Record<string, unknown> }[];
  /** 当前 surface 节点 seq（模型可见顺序）。 */
  surface(): readonly number[];
  /** 按 seq 读日志事件。 */
  eventAt(seq: number): unknown;
  /** 批量写入。 */
  append(inputs: readonly unknown[]): readonly { seq: number }[];
  /** 宿主 `ctx.sessions.flush`。 */
  flush(): Promise<boolean>;
  /** 记一条诊断。 */
  trace(message: string): void;
}

/** 恢复的预检结果。 */
export type RestoreCheck =
  | {
      ok: true;
      record: CompactionRecord;
      replaceSeq: number;
      /** **占位节点**的完整 data：写入时只换 `message.content`，其余必须原样。 */
      placeholderData: Record<string, unknown>;
      /** 原文内容块（按 `targetSeq` 读日志原事件）。 */
      originalContent: unknown[];
    }
  | { ok: false; reason: string };

/**
 * 恢复前预检：目标必须是我们压的、仍在 surface 上、且原文哈希与账本一致。
 *
 * 任何一项不过都**不写**——恢复写的是会话日志，写错无法回滚。
 */
export async function checkRestore(
  record: CompactionRecord | undefined,
  deps: RestoreDeps,
): Promise<RestoreCheck> {
  if (record === undefined) return { ok: false, reason: "账本里没有这条记录" };
  if (record.sessionId !== deps.sessionId) return { ok: false, reason: "记录的会话与当前会话不一致" };
  if (record.replaceSeq === undefined) return { ok: false, reason: "记录里没有 replaceSeq（压缩未落盘）" };
  if (record.state !== "applied") return { ok: false, reason: `记录状态是 ${record.state}，不是 applied` };

  const surface = deps.surface();
  if (!surface.includes(record.replaceSeq)) {
    return { ok: false, reason: "占位节点已不在 surface 上（可能被宿主压缩或 pruner 覆盖）" };
  }

  // 原文按 targetSeq 读日志原事件（不是当前 surface 节点——那已经是占位了）。
  const original = deps.eventAt(record.targetSeq);
  if (original === undefined || original === null) {
    return { ok: false, reason: "日志里没有原文事件（可能被轮转、截断或删除）" };
  }
  const data = (original as { data?: unknown }).data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { ok: false, reason: "原文事件没有 data" };
  }
  const message = (data as { message?: unknown }).message;
  const content = typeof message === "object" && message !== null ? (message as { content?: unknown }).content : undefined;
  if (!Array.isArray(content)) return { ok: false, reason: "原文事件没有 message.content" };

  const actual = await hashContent(content);
  if (actual !== record.originalHash) {
    return { ok: false, reason: `原文哈希不一致（账本 ${record.originalHash.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）` };
  }

  // ⚠️ 写入时必须用**占位节点**的 data，只换 `message.content`。
  // 宿主的 replace 契约要求除 content 外 data 深度 JSON 相等
  // （`assertToolResultRewrite`）；用原事件的 data 会因为 `step` / `toolCallId` /
  // `message.id` 不同而被拒（实测：`tool/result surface replacement may change only content`）。
  const placeholder = deps.eventAt(record.replaceSeq);
  const placeholderData = (placeholder as { data?: unknown } | undefined)?.data;
  if (typeof placeholderData !== "object" || placeholderData === null || Array.isArray(placeholderData)) {
    return { ok: false, reason: "占位节点没有 data（可能已被宿主压缩或 pruner 覆盖）" };
  }
  return {
    ok: true,
    record,
    replaceSeq: record.replaceSeq,
    placeholderData: placeholderData as Record<string, unknown>,
    originalContent: content,
  };
}

/**
 * 构造恢复的批量 append 入参。
 *
 * 与压缩同构：`compaction/prune` + `tool/result`（replace）相邻，
 * 只是内容换回原文、目标换成占位节点。
 *
 * `placeholderData` 必须是**占位节点**的 data：宿主只允许改 `message.content`，
 * 其余字段（`step` / `toolCallId` / `message.id`）必须与当前 surface 节点一致。
 */
export function restoreInputs(
  replaceSeq: number,
  placeholderData: Record<string, unknown>,
  originalContent: unknown[],
  placeholderTokens: number,
): unknown[] {
  const message =
    typeof placeholderData.message === "object" && placeholderData.message !== null
      ? (placeholderData.message as Record<string, unknown>)
      : {};
  return [
    [
      "compaction/prune",
      {
        shadowedRange: { start: replaceSeq, end: replaceSeq },
        shadowedSeqs: [replaceSeq],
        shadowedTokenCount: placeholderTokens,
      },
    ],
    [
      "tool/result",
      { ...placeholderData, message: { ...message, content: originalContent } },
      {
        surfaceOp: { op: "replace", startSeq: replaceSeq, endSeq: replaceSeq },
        sourceEventSeqs: [replaceSeq],
      },
    ],
  ];
}

/** 恢复的执行结果。 */
export interface RestoreResult {
  landed: boolean;
  reason?: string;
  /** 写入的 replace 事件 seq（恢复后的节点）。 */
  restoredSeq?: number;
}

/**
 * 在 marker turn 的 `pre-step` 里执行恢复。
 *
 * 必须在轮次仍打开时调用（marker turn 的 pre-step 满足）。
 * 异常一律转成返回值：pre-step 抛错会让整轮以 error 结束。
 */
export async function executeRestore(
  record: CompactionRecord | undefined,
  deps: RestoreDeps,
): Promise<RestoreResult> {
  const check = await checkRestore(record, deps);
  if (!check.ok) {
    deps.trace(`恢复预检未通过：${check.reason}`);
    return { landed: false, reason: check.reason };
  }
  const inputs = restoreInputs(
    check.replaceSeq,
    check.placeholderData,
    check.originalContent,
    check.record.replacedTokens,
  );
  let seqs: readonly { seq: number }[];
  try {
    seqs = deps.append(inputs);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    deps.trace(`恢复写入失败：${reason}`);
    return { landed: false, reason };
  }
  const restoredSeq = seqs.at(-1)?.seq;
  // flush 的 rejection 必须吞掉（pre-step 抛错会让整轮失败）。
  try {
    await deps.flush();
  } catch (error) {
    deps.trace(`恢复 flush 失败（事件已入日志）：${error instanceof Error ? error.message : String(error)}`);
  }
  return { landed: true, ...(restoredSeq === undefined ? {} : { restoredSeq }) };
}
