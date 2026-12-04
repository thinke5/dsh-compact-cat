/**
 * 会话事件的宽松形状。投影只依赖这些字段，宿主事件结构变化时也不会直接崩掉。
 */

export interface RawEvent {
  type: string;
  seq: number;
  time?: number;
  data?: Record<string, unknown>;
  /** 宿主的 surface 操作：裸字符串，或带目标区间的对象。 */
  surfaceOp?: SurfaceOp;
  sourceEventSeqs?: number[];
}

export interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: string;
}

export interface RawMessage {
  role?: string;
  content?: ContentBlock[] | string;
  source?: { kind?: string; commandId?: string };
  toolCallId?: string;
  isError?: boolean;
}

/** 宿主的 surface 操作：裸字符串，或带目标区间的对象。 */
export type SurfaceOp = string | { op?: string; startSeq?: number; endSeq?: number };

/** 事件上可能出现的 surface 操作字段（replace / compaction 摘要）。 */
export interface SurfaceFields {
  surfaceOp?: SurfaceOp;
  sourceEventSeqs?: number[];
}

export function data(event: RawEvent): Record<string, unknown> {
  const value = event.data;
  return value && typeof value === "object" ? value : {};
}

/**
 * 消息事件有两种形状：assistant/message 与 tool/result 把消息放在 `data.message`，
 * user/session 消息直接把 role/content 放在 `data` 上。
 */
export function messageOf(event: RawEvent): RawMessage | undefined {
  const payload = data(event);
  const nested = payload.message;
  if (nested && typeof nested === "object") return nested as RawMessage;
  const hasMessageFields =
    payload.role !== undefined ||
    Array.isArray(payload.content) ||
    payload.toolCallId !== undefined;
  if (!hasMessageFields) return undefined;
  return payload as RawMessage;
}

export function blocksOf(message: RawMessage | undefined): ContentBlock[] {
  if (!message) return [];
  if (typeof message.content === "string") return [{ type: "text", text: message.content }];
  return Array.isArray(message.content) ? message.content : [];
}

/** 把消息内容拼成纯文本，供摘录与详情使用。 */
export function textOf(message: RawMessage | undefined): string {
  return blocksOf(message)
    .map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

/** 读取 replace 的目标区间；裸字符串形态没有区间，返回 undefined。 */
export function replaceRange(event: RawEvent): { start: number; end: number } | undefined {
  const op = surfaceOf(event).surfaceOp;
  if (typeof op !== "object" || op === null || op.op !== "replace") return undefined;
  if (op.startSeq === undefined) return undefined;
  return normalizeRange(op.startSeq, op.endSeq ?? op.startSeq);
}

/**
 * 遮蔽区间的统一出口：必须是有限整数、`start <= end`、且跨度有界。
 *
 * 会话 jsonl 是磁盘上的外部数据，`endSeq` 写成 `1e15` 或字符串时，
 * 下游按区间逐 seq 展开会长时间占满 CPU 与内存。所以非法区间一律按"没有区间"
 * 处理，不让一条畸形事件把整条轨迹接口拖死。
 */
const MAX_RANGE_SPAN = 100_000;

function normalizeRange(start: unknown, end: unknown): { start: number; end: number } | undefined {
  if (typeof start !== "number" || typeof end !== "number") return undefined;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (start < 0 || end < start) return undefined;
  if (end - start > MAX_RANGE_SPAN) return undefined;
  return { start, end };
}

/** 压缩计量事件：shadowedRange 是它的数据字段，不在 surfaceOp 上。 */
export const COMPACTION_EVENTS = ["compaction/summary", "compaction/prune"] as const;

/**
 * 一次压缩遮蔽了哪一段：宿主优先写 `compaction/summary|prune` 的 `shadowedRange`，
 * 只有旧数据才把区间写在 replace 事件自己的 surfaceOp 上。
 *
 * 两种写法都要认：计量事件缺 `shadowedRange` 时回退到它自己的 `surfaceOp`，
 * 否则旧数据里的整段遮蔽会凭空消失。
 */
export function shadowRangeOf(event: RawEvent): { start: number; end: number } | undefined {
  if ((COMPACTION_EVENTS as readonly string[]).includes(event.type)) {
    const range = data(event).shadowedRange as { start?: unknown; end?: unknown } | undefined;
    const normalized = range === undefined ? undefined : normalizeRange(range.start, range.end);
    // 计量事件没有 shadowedRange 时回退 surfaceOp（见上）。
    return normalized ?? replaceRange(event);
  }
  return replaceRange(event);
}

/** 一条压缩事件对模型可见的“替身”：summary/prune 自身是一条 surface 消息。 */
export function isCompaction(event: RawEvent): boolean {
  return (COMPACTION_EVENTS as readonly string[]).includes(event.type);
}

export function surfaceOf(event: RawEvent): SurfaceFields {
  return { surfaceOp: event.surfaceOp, sourceEventSeqs: event.sourceEventSeqs };
}

export function isReplace(event: RawEvent): boolean {
  const op = surfaceOf(event).surfaceOp;
  // 宿主既把 surfaceOp 写成 `{ op: "replace", ... }`，也写成裸字符串 `"append" | "replace"`。
  if (op === "replace") return true;
  return typeof op === "object" && op?.op === "replace";
}

/** 截断到一行，用于签名与标题。 */
export function oneLine(text: string, limit = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
