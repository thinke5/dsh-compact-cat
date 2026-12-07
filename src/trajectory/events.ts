/**
 * 会话事件的宽松形状。投影只依赖这些字段，宿主事件结构变化时也不会直接崩掉。
 */

import { FOLD_TYPES, replaceEndpoints, shadowedSeqsAt } from "./surface.js";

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
 * 遮蔽区间的统一出口：必须是有限非负整数。
 *
 * ⚠️ 宿主的 `shadowedRange` 是 **surface 位置区间**，`start` 可以大于 `end`
 * （`dsh-compaction/src/types.ts` L108–115；V4 校验器 `relationships.ts` L255–264
 * 对两个端点各自 `indexOf`，要求 `shadowedSeqs` 精确等于当前 surface 切片）。
 * 所以这里**不再要求 `start <= end`**，也不再用 `end - start` 判跨度上限——
 * 位置区间与 seq 区间是两个坐标系，混着算会让「先小 replace、再宿主大 summary」
 * 的整段遮蔽凭空消失。
 *
 * 真正的遮蔽集合以 `shadowedSeqs` 为准（`shadowSeqsOf`）；本函数只用于展示与归并键。
 *
 * 会话 jsonl 是磁盘上的外部数据，非整数 / 负数 / 非数字一律按"没有区间"处理。
 */
function normalizeRange(start: unknown, end: unknown): { start: number; end: number } | undefined {
  if (typeof start !== "number" || typeof end !== "number") return undefined;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (start < 0 || end < 0) return undefined;
  return { start, end };
}

/** `shadowedSeqs` 的长度上限：外部数据里一个超大数组会放大内存与后续遍历成本。 */
const MAX_SHADOW_SEQS = 100_000;

/** 遮蔽集合的权威来源；缺失时返回 undefined，由调用方回退到区间定位。 */
export function shadowSeqsOf(event: RawEvent): number[] | undefined {
  const raw = data(event).shadowedSeqs;
  if (!Array.isArray(raw)) return undefined;
  const seqs: number[] = [];
  for (const value of raw) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) continue;
    seqs.push(value);
    if (seqs.length >= MAX_SHADOW_SEQS) break;
  }
  return seqs;
}

/**
 * 单条事件的遮蔽集合（不依赖 surface 折叠）：只认权威字段 `shadowedSeqs`。
 *
 * 需要按 `shadowedRange` 定位时用 `shadowingOf`——那个端点是 surface 上的节点 seq，
 * 必须结合折叠才能解析，单独看一条事件算不出来。
 */
export function shadowSeqsExpanded(event: RawEvent): number[] | undefined {
  return shadowSeqsOf(event);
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

/**
 * 一条被压缩掉的原文最终是怎么处理的。
 *
 * - `extract`：被 `compaction/summary` 摘录，原文从上下文里换成一段摘录；
 * - `prune`：被 `compaction/prune` 直接剪掉，原文不再占上下文；
 * - `restored`：曾被压缩、之后又被恢复回原文（restore 也是一次 replace）。
 *
 * 恢复必须单列一态：否则「后写为准」会把恢复后的节点仍标成 `prune`，
 * 界面上就是"这条原文已被删除"，而它其实已经回来了。
 */
export type Fate = "extract" | "prune" | "restored";

/** 写压缩事件时“摘”与“删”的区分：`compaction/prune` 是删，其余（summary）都是摘。 */
function fateOf(event: RawEvent): Fate {
  return event.type === "compaction/prune" ? "prune" : "extract";
}

/** 内容块的规范化指纹：判断"这次 replace 写回的是不是原文"。 */
function contentFingerprint(message: RawMessage | undefined): string {
  if (!message) return "";
  return JSON.stringify(blocksOf(message));
}

/** 没有 surface 上下文时按数值区间展开（旧数据 / 孤立事件的兼容路径）。 */
const MAX_NUMERIC_SPAN = 100_000;

/**
 * 数值展开只用于**旧数据与孤立事件**：那些形态里区间端点是日志 seq，
 * 宿主保证 `start <= end`。位置区间（`start > end`）只在 surface 定位路径里合法，
 * 走数值展开会凭空造出一段遮蔽。
 */
function numericRangeOf(range: { start: number; end: number } | undefined): number[] | undefined {
  if (range === undefined) return undefined;
  if (range.end < range.start) return undefined;
  if (range.end - range.start > MAX_NUMERIC_SPAN) return undefined;
  const seqs: number[] = [];
  for (let seq = range.start; seq <= range.end; seq += 1) seqs.push(seq);
  return seqs;
}

/**
 * 逐事件推进 surface，产出"每条压缩/替换事件遮蔽了哪些 seq"。
 *
 * 遮蔽集合的来源按可靠性排序：
 * 1. `shadowedSeqs`（宿主权威字段，不依赖任何区间解释）；
 * 2. `shadowedRange` 的两个端点在**该事件之前的 surface** 上定位（与宿主
 *    `span()` 同规则：`surface.indexOf(start)` / `indexOf(end)` 取切片）。
 *    端点是 surface 上的**节点 seq**，不是日志位置，且 `start` 可以大于 `end`
 *    ——两次 replace 之后 surface 上的相对位置会翻转；
 * 3. replace 事件自己的 `surfaceOp`（旧数据）。
 *
 * 不能按 seq 数值区间展开：那样会在「先小 replace、再宿主大 summary」时
 * 让整段遮蔽凭空消失、token 扣减错乱。
 */
export function shadowingOf(events: readonly RawEvent[]): {
  /** 事件 seq → 它遮蔽的节点 seq（按可见顺序）。 */
  shadowed: Map<number, number[]>;
  /** 恢复事件 seq → 它把哪些**原始节点**写回了原文。 */
  restored: Map<number, number[]>;
  /** 折叠出的当前可见节点序列。 */
  surface: number[];
} {
  const shadowed = new Map<number, number[]>();
  const restored = new Map<number, number[]>();
  const bySeq = new Map<number, RawEvent>();
  for (const event of events) bySeq.set(event.seq, event);

  /**
   * 一个节点最初是由哪个**非替身**事件来的。
   *
   * `originOf` 记录"替身事件 Y 取代了节点 X"，即 `originOf(Y) = X`（指向来源）。
   * 查询时从 Y 出发沿链下溯到根，根就是真正的原文。
   *
   * 例：原始 2 ← 占位 3 ← 恢复 5，即 `originOf(3)=2`、`originOf(5)=3`。
   * `originalOf(5)` → 3 → 2，停在 2（append 事件，非替身）⇒ 原文。
   */
  const originOf = new Map<number, number>();
  const originalOf = (seq: number): RawEvent | undefined => {
    let current = seq;
    const seen = new Set<number>([seq]);
    for (let hop = 0; hop < 64; hop += 1) {
      const next = originOf.get(current);
      if (next === undefined || seen.has(next)) break;
      seen.add(next);
      current = next;
    }
    const root = bySeq.get(current);
    return root !== undefined && isReplace(root) ? undefined : root;
  };

  // 增量折叠：与 surface.ts 的 foldSurface 同规则，但需要"事件之前的 surface"
  // 来解析 compaction 的 shadowedRange，所以这里自己推进。
  const nodes: number[] = [];
  let protectedHead: number | undefined;
  const foldOne = (event: RawEvent): number[] | undefined => {
    if (!FOLD_TYPES.has(event.type)) return undefined;
    if (!isReplace(event)) {
      // compaction 事件在**新数据**里没有 surfaceOp（它是 log-only 计量事件），
      // 不能当 append 推进序列；只有带 surfaceOp 的旧数据形态才走下面的 replace 分支。
      if (isCompaction(event)) return undefined;
      if (event.type === "system/message" && nodes.length === 0) protectedHead = event.seq;
      nodes.push(event.seq);
      return undefined;
    }
    const endpoints = replaceEndpoints(event);
    if (endpoints === undefined) return undefined;
    const first = nodes.indexOf(endpoints.start);
    const last = nodes.indexOf(endpoints.end);
    if (first < 0 || last < first) return undefined;
    const removed = nodes.slice(first, last + 1);
    if (Array.isArray(event.sourceEventSeqs)) {
      const sources = event.sourceEventSeqs;
      if (removed.some((seq) => !sources.includes(seq))) return undefined;
    }
    if (protectedHead !== undefined && removed.includes(protectedHead)) {
      if (event.type !== "system/message" || removed.length !== 1) return undefined;
      protectedHead = event.seq;
    }
    nodes.splice(first, removed.length, event.seq);
    return removed;
  };

  for (const event of events) {
    if (isCompaction(event)) {
      // 计量事件自身不是 surface 事件：遮蔽集合取自它的数据字段，
      // 定位用的是"它之前"的 surface 快照。
      let seqs = shadowedSeqsAt(event, nodes);
      if (seqs === undefined && isReplace(event)) {
        // 旧数据：区间写在 compaction 事件自己的 surfaceOp 上。
        // 它同时是 replace，要先按 replace 折叠进序列（否则后续定位全错）。
        const removed = foldOne(event);
        if (removed !== undefined) {
          shadowed.set(event.seq, removed);
          continue;
        }
        if (nodes.length === 0) seqs = numericRangeOf(shadowRangeOf(event));
      }
      if (seqs !== undefined) shadowed.set(event.seq, seqs);
      continue;
    }
    const removed = foldOne(event);
    if (removed === undefined) {
      // 端点不在当前可见序列上。两种可能：
      // 1. 畸形事件（真实日志里宿主保证端点在 surface 上）——宁可少算不能错算；
      // 2. 旧数据 / 单元测试夹具：这条 replace 孤立存在，前面没有任何 surface 事件，
      //    于是"当前可见序列"是空的，无从 indexOf。
      // 只在序列为空时回退按数值区间展开，兼容旧数据形态。
      if (nodes.length > 0) continue;
      const seqs = numericRangeOf(shadowRangeOf(event));
      if (seqs !== undefined) shadowed.set(event.seq, seqs);
      continue;
    }
    shadowed.set(event.seq, removed);
    // 这次 replace 成了新的"替身"：它的来源是它遮蔽的那一批节点。
    // 只记第一个被遮蔽节点作为来源代表（单节点 prune 是二期主线；
    // 多节点卡片被遮蔽时，恢复识别按首个节点判定）。
    const first = removed[0];
    if (first !== undefined) originOf.set(event.seq, first);
    // 恢复识别：写回的内容是否等于被遮蔽节点"最初"的原文。
    //
    // restore 遮蔽的是**占位节点**（seq 3），而不是原始节点（seq 2），
    // 所以要沿遮蔽链回溯到最初被遮蔽的那个事件再比内容指纹。
    // 直接比 seq 3 的内容（占位文本）永远不相等。
    const written = contentFingerprint(messageOf(event));
    const origins: number[] = [];
    for (const seq of removed) {
      const root = originalOf(seq);
      if (root !== undefined && contentFingerprint(messageOf(root)) === written) origins.push(root.seq);
    }
    if (origins.length > 0) restored.set(event.seq, origins);
  }

  return { shadowed, restored, surface: nodes };
}

/**
 * 每个被压缩掉的事件 seq 最终的处理结果。
 *
 * 真实会话里 prune 与 summary 的区间会重叠：先 prune 掉一批结果，后面一次大 summary
 * 又把整段盖住。这时以**后写的那次**（seq 更大）为准，先写的不能算数——否则同一条
 * 原文会被标成它最后一次压缩之前的状态。
 *
 * **恢复识别**：一次 replace 若把某节点的内容写回成"与它遮蔽的原始事件内容相同"，
 * 那个原始 seq 的最终状态是 `restored` 而不是 `prune`。判据是内容指纹相等——
 * 账本可能丢失或不可读，不能作为投影层的唯一依据。
 *
 * 没有对应 compaction 事件的旧数据（区间只写在 replace 的 surfaceOp 上）按摘处理：
 * 从模型可见视图里消失且不留摘录痕迹的写法宿主已经不再产出。
 */
export function fatesOf(events: readonly RawEvent[]): Map<number, Fate> {
  const { shadowed, restored } = shadowingOf(events);
  const fates = new Map<number, { fate: Fate; at: number }>();

  for (const event of events) {
    const seqs = shadowed.get(event.seq);
    if (seqs === undefined) continue;
    const fate = fateOf(event);
    const origins = restored.get(event.seq);
    if (origins !== undefined) {
      // 这次 replace 是一次恢复：它遮蔽的是占位节点，原文已经回来了。
      // 原始节点标 restored，占位节点不再算"被压缩"。
      for (const origin of origins) fates.set(origin, { fate: "restored", at: event.seq });
      for (const seq of seqs) fates.delete(seq);
      continue;
    }
    for (const seq of seqs) {
      const known = fates.get(seq);
      if (known !== undefined && known.at >= event.seq) continue;
      fates.set(seq, { fate, at: event.seq });
    }
  }
  return new Map([...fates].map(([seq, entry]) => [seq, entry.fate]));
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
