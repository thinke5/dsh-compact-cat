/**
 * 会话 surface 折叠：把日志折叠成"模型可见的节点 seq 序列"。
 *
 * 宿主的两套区间是**不同坐标系**，这是二期最容易踩的坑：
 *
 * - `surfaceOp: { op: 'replace', startSeq, endSeq }` 与 `compaction/*` 的
 *   `shadowedRange`：端点是**当前 surface 上的节点 seq**。宿主按位置解析
 *   （`dsh-session-format-v3-to-v4/src/relationships.ts` L143–146 `foldSurface`、
 *   L255–264 `span`：两个端点各自 `surface.indexOf(...)`，要求 `shadowedSeqs`
 *   精确等于 `surface.slice(first, last + 1)`）。
 *   ⇒ `start` **可以大于** `end`（两次 replace 之后，surface 上的相对位置会翻转）。
 * - `shadowedSeqs`：**权威集合**，不依赖任何区间解释。
 *
 * 所以遮蔽集合必须走 surface 折叠，不能按 seq 数值区间展开——数值展开会在
 * 「先小 replace、再宿主大 summary」时让整段遮蔽凭空消失、token 扣减错乱。
 *
 * 折叠规则与宿主 `foldSurface` 一致：
 * - `append`：把自身 seq 推到 surface 尾部；
 * - `replace`：找到 `startSeq`/`endSeq` 在当前 surface 上的位置，删掉这一段，
 *   把自身 seq 插到原位置。
 * - 受保护头（surface 节点 0 的 `system/message`）不可被非 `system/message` 遮蔽。
 *
 * 纯函数：不读时钟、不访问磁盘。同样的事件永远得到同样的 surface。
 */

/**
 * 进入投影层"可见工件"的事件类型。
 *
 * ⚠️ 与宿主 `SURFACE_EVENT_TYPES`（5 类消息事件）**不是同一个集合**：
 * 投影层还要把 `tool/call` 与 `tool/ptc-dispatch` 当作可见工件挂到树上
 * （它们在宿主 surface 上不存在——宿主的 surface 只含能产出 LLM 消息的事件）。
 *
 * 但 replace 的 `startSeq`/`endSeq` 与 compaction 的 `shadowedRange` 端点
 * 都是**宿主 surface 上的节点 seq**。所以定位遮蔽集合时必须用宿主口径折叠，
 * 而"哪些工件算可见"用投影层口径——两者不可互换：
 * 用投影层口径去 `indexOf` 宿主端点，会把位置算错。
 */
export const SURFACE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "system/message",
  "developer/message",
  "user/message",
  "assistant/message",
  "tool/result",
]);

/** 折叠进"可见工件序列"的事件类型。 */
export const FOLD_TYPES: ReadonlySet<string> = new Set([
  ...SURFACE_EVENT_TYPES,
  "tool/call",
  "tool/ptc-dispatch",
  // 旧数据里 compaction 事件自身带 surfaceOp，是一条 replace 替身：
  // 它会进序列（否则后续端点定位全错）。新数据不带 surfaceOp，不受影响。
  "compaction/summary",
  "compaction/prune",
]);

/** 替换节点的规模上限：外部数据里一个超大区间会放大内存与遍历成本。 */
const MAX_SURFACE_SPAN = 100_000;

/** 没有 surface 上下文时按数值区间展开的上限（防磁盘上的 `endSeq: 1e15`）。 */
const MAX_NUMERIC_SPAN = 100_000;

/** 一条事件的 surface 操作是否是 replace（对象形态或裸字符串）。 */
export function isReplaceOp(event: { surfaceOp?: unknown }): boolean {
  const op = event.surfaceOp;
  if (op === "replace") return true;
  return typeof op === "object" && op !== null && (op as { op?: unknown }).op === "replace";
}

/** 读取 replace 的目标端点；非 replace 或端点非法时返回 undefined。 */
export function replaceEndpoints(event: {
  surfaceOp?: unknown;
}): { start: number; end: number } | undefined {
  const op = event.surfaceOp;
  if (typeof op !== "object" || op === null) return undefined;
  const record = op as { op?: unknown; startSeq?: unknown; endSeq?: unknown };
  if (record.op !== "replace") return undefined;
  const start = record.startSeq;
  const end = record.endSeq ?? record.startSeq;
  if (typeof start !== "number" || typeof end !== "number") return undefined;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (start < 0 || end < 0) return undefined;
  return { start, end };
}

/** 折叠过程中的一次替换：遮蔽了哪些 seq、发生在哪条事件上。 */
export interface SurfaceReplacement {
  /** 发起替换的事件 seq。 */
  seq: number;
  /** 被遮蔽的节点 seq，按 surface 顺序。 */
  shadowedSeqs: number[];
}

/** 折叠结果：当前 surface 与全部替换记录。 */
export interface SurfaceFold {
  /** 当前模型可见的节点 seq，按模型可见顺序。 */
  nodes: number[];
  /** 按事件顺序发生的替换。 */
  replacements: SurfaceReplacement[];
  /** 受保护头（surface 节点 0 的 system/message）的 seq。 */
  protectedHead?: number;
}

/** 事件上折叠所需的最小形状。 */
export interface SurfaceFoldInput {
  type: string;
  seq: number;
  surfaceOp?: unknown;
  sourceEventSeqs?: unknown;
}

/**
 * 按宿主 `foldSurface` 的规则折叠出 surface 与替换记录。
 *
 * 非法 replace（端点不在当前 surface、`end` 在 `start` 之前、
 * `sourceEventSeqs` 没覆盖全部被遮蔽节点、遮蔽受保护头）**不抛错**，
 * 而是跳过这一条：日志是磁盘上的外部数据，一条畸形事件不该让整个投影挂掉。
 * 跳过的代价是这条 replace 的遮蔽不计入——宁可少算，不能错算。
 */
export function foldSurface(events: readonly SurfaceFoldInput[]): SurfaceFold {
  const nodes: number[] = [];
  const replacements: SurfaceReplacement[] = [];
  let protectedHead: number | undefined;

  for (const event of events) {
    if (!FOLD_TYPES.has(event.type)) continue;
    if (!isReplaceOp(event)) {
      // 只有 append 形态才进 surface 尾部；缺 surfaceOp 的按 append 处理（宽松）。
      if (event.type === "system/message" && nodes.length === 0) protectedHead = event.seq;
      nodes.push(event.seq);
      continue;
    }
    const endpoints = replaceEndpoints(event);
    if (endpoints === undefined) continue;
    const first = nodes.indexOf(endpoints.start);
    const last = nodes.indexOf(endpoints.end);
    if (first < 0 || last < first) continue;
    if (last - first > MAX_SURFACE_SPAN) continue;
    const removed = nodes.slice(first, last + 1);
    // 宿主要求 sourceEventSeqs 覆盖全部被遮蔽节点（relationships.ts L142）。
    if (Array.isArray(event.sourceEventSeqs)) {
      const sources = event.sourceEventSeqs;
      if (removed.some((seq) => !sources.includes(seq))) continue;
    }
    if (protectedHead !== undefined && removed.includes(protectedHead)) {
      // 只有 system/message 恰好替换它自己才允许（宿主 foldSurface L143–146）。
      if (event.type !== "system/message" || removed.length !== 1) continue;
      protectedHead = event.seq;
    }
    nodes.splice(first, removed.length, event.seq);
    replacements.push({ seq: event.seq, shadowedSeqs: removed });
  }

  return { nodes, replacements, ...(protectedHead === undefined ? {} : { protectedHead }) };
}

/**
 * 一条 compaction 计量事件遮蔽了哪些 seq。
 *
 * 优先 `shadowedSeqs`（权威）；缺失时用 `shadowedRange` 的两个端点
 * 在**当前 surface** 上定位（与宿主 `span()` 同规则），拿这一段切片。
 *
 * `surface` 必须是"这条事件之前"的 surface——调用方按顺序折叠时逐条传入。
 * 传入 `undefined` 表示无法定位（端点不在 surface 上），返回 undefined。
 */
export function shadowedSeqsAt(
  event: { data?: Record<string, unknown> },
  surface: readonly number[] | undefined,
): number[] | undefined {
  const payload = event.data ?? {};
  const raw = payload.shadowedSeqs;
  if (Array.isArray(raw)) {
    const seqs: number[] = [];
    for (const value of raw) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) continue;
      seqs.push(value);
      if (seqs.length >= MAX_SURFACE_SPAN) break;
    }
    return seqs;
  }
  const range = payload.shadowedRange as { start?: unknown; end?: unknown } | undefined;
  if (range === undefined) return undefined;
  const { start, end } = range;
  if (typeof start !== "number" || typeof end !== "number") return undefined;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (start < 0 || end < 0) return undefined;

  // 端点能在当前 surface 上定位：按宿主 span() 的规则取切片。
  if (surface !== undefined && surface.length > 0) {
    const first = surface.indexOf(start);
    const last = surface.indexOf(end);
    if (first < 0 || last < first) return undefined;
    if (last - first > MAX_SURFACE_SPAN) return undefined;
    return surface.slice(first, last + 1);
  }

  // 没有可定位的 surface（单元测试夹具只给了 compaction 事件）：
  // 回退按数值区间展开，兼容旧数据与既有测试。
  // 位置区间（start > end）只在 surface 定位路径里合法，走数值展开会凭空造出一段遮蔽。
  if (end < start) return undefined;
  if (end - start > MAX_NUMERIC_SPAN) return undefined;
  const seqs: number[] = [];
  for (let seq = start; seq <= end; seq += 1) seqs.push(seq);
  return seqs;
}
