/**
 * 原文读取通道：按 `targetSeq` 从会话日志取回原文，并用账本的 `originalHash` 校验。
 *
 * 为什么必须账本驱动：`shadowedText`（`trajectory/detail.ts`）按 seq 找原事件，
 * 选中**我们的占位节点**时读回的是占位本身——一期没有自己的写入所以看不出来，
 * 二期一开始写就会读错。
 *
 * 纯逻辑（不依赖宿主）：调用方传入"按 seq 取事件"的函数与账本记录。
 */
import { hashContent } from "./hash.js";
import { parseHandle } from "./hash.js";
import type { CompactionRecord } from "./record.js";

/**
 * 取回结果。三态是**可识别的 typed 结果**，不是异常：
 * `missing` 表示日志被轮转/截断/删除，占位模板必须已经向模型声明过这种可能。
 */
export type RecallState = "ok" | "missing" | "mismatch" | "unknown-handle";

export interface RecallResult {
  state: RecallState;
  /** 仅 `ok` 时有值：原文内容块数组。 */
  content?: unknown;
  /** 命中的账本记录。 */
  record?: CompactionRecord;
  /** 人类可读的原因（供 UI 与诊断）。 */
  reason?: string;
}

/** 按 seq 取日志事件的读面（宿主 `session.eventAt` 的最小形状）。 */
export type EventReader = (seq: number) => unknown;

/** 账本查询面：按句柄或 `targetSeq` 找当前有效记录。 */
export interface RecordLookup {
  byHandle(handle: string): CompactionRecord | undefined;
  byTargetSeq(targetSeq: number): CompactionRecord | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 从事件里取出 `data.message.content`（原文内容块数组）。 */
export function contentOfEvent(event: unknown): unknown {
  if (!isRecord(event)) return undefined;
  const payload = event.data;
  if (!isRecord(payload)) return undefined;
  const message = payload.message;
  if (!isRecord(message)) return undefined;
  return message.content;
}

/**
 * 按句柄取回原文并校验哈希。
 *
 * 顺序很重要：**先查账本拿 `originalHash`，再读日志校验**。
 * 反过来（先读再校验）会在账本丢失时把任意内容当成原文返回。
 */
export async function recallByHandle(
  handle: string,
  lookup: RecordLookup,
  readEvent: EventReader,
): Promise<RecallResult> {
  const parsed = parseHandle(handle);
  if (parsed === undefined) return { state: "unknown-handle", reason: `句柄无法解析：${handle}` };
  const record = lookup.byHandle(handle) ?? lookup.byTargetSeq(parsed.targetSeq);
  if (record === undefined) {
    return { state: "unknown-handle", reason: `账本里没有 ${handle} 的记录` };
  }
  // 句柄里的 sessionId 必须与记录一致：跨会话句柄不允许解析到别的会话记录上。
  if (record.sessionId !== parsed.sessionId) {
    return { state: "unknown-handle", reason: "句柄的会话与账本记录不一致" };
  }
  let event: unknown;
  try {
    event = readEvent(record.targetSeq);
  } catch (error) {
    return {
      state: "missing",
      record,
      reason: `日志不可读：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (event === undefined || event === null) {
    return { state: "missing", record, reason: "日志里没有该事件（可能被轮转、截断或删除）" };
  }
  const content = contentOfEvent(event);
  if (content === undefined) {
    return { state: "mismatch", record, reason: "该事件没有 message.content，原文不可用" };
  }
  const actual = await hashContent(content);
  if (actual !== record.originalHash) {
    // 哈希不一致一律报 corruption：绝不静默返回（原文是明确的注入放大面）。
    return {
      state: "mismatch",
      record,
      reason: `原文哈希不一致（账本 ${record.originalHash.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`,
    };
  }
  return { state: "ok", content, record };
}

/**
 * 按 `targetSeq` 取回原文（UI 详情用）：与 `recallByHandle` 同一套校验，
 * 只是入口不同——UI 手里拿的是 seq，不是句柄。
 */
export async function recallByTargetSeq(
  targetSeq: number,
  lookup: RecordLookup,
  readEvent: EventReader,
): Promise<RecallResult> {
  const record = lookup.byTargetSeq(targetSeq);
  if (record === undefined) {
    return { state: "unknown-handle", reason: `账本里没有 targetSeq=${targetSeq} 的记录` };
  }
  return recallByHandle(record.handle, lookup, readEvent);
}
