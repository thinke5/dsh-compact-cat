/**
 * 候选判据：surface 上哪些 `tool/result` 可以被压缩。
 *
 * 纯函数：不依赖宿主、不读时钟、不访问磁盘。
 *
 * ⚠️ 判据经全量实测修正（docs/plan-phase2.md §6.1.2）：**不是**"无 `sourceEventSeqs`"。
 * 217 个真实会话 / 9934 个 `tool/result` 实测，append 的 `tool/result` 本来就带
 * `sourceEventSeqs: [tool/call 的 seq]`（9809 个，0 例外），按"无 sourceEventSeqs"
 * 判会命中 0 个候选，策略层永远空转。
 */

/** 宿主的 surface 事件类型（能产出 LLM 消息的）。 */
const SURFACE_TYPES: ReadonlySet<string> = new Set([
  "system/message",
  "developer/message",
  "user/message",
  "assistant/message",
  "tool/result",
]);

/** 折叠所需的事件最小形状。 */
export interface CandidateEvent {
  type: string;
  seq: number;
  surfaceOp?: unknown;
  sourceEventSeqs?: unknown;
  data?: Record<string, unknown>;
}

/** 一个候选节点。 */
export interface Candidate {
  /** 当前 surface 上的节点 seq（= 原生 append 事件自己的 seq）。 */
  seq: number;
  /** 发起它的 `tool/call` 事件 seq（来自 `sourceEventSeqs`）。 */
  callSeq: number;
  /** 所属轮次（从 `tool/call` 的 `data.turn` 读）。 */
  turn: number;
  /** 结果内容块数组。 */
  content: unknown[];
  /** 结构化的失败信号（见 `classifyOutcome`）。 */
  outcome: Outcome;
  /** 发起它的工具名（`tool/call` 的 `data.name`）；跨规则策略要用。 */
  tool: string;
  /** 发起它的调用参数（`tool/call` 的 `data.arguments`）。 */
  args: unknown;
}

/** 结果分类：只看结构信号，不靠关键词猜测。 */
export type Outcome = "success" | "failure" | "unknown";

/** 一条事件是否为 replace（对象形态或裸字符串）。 */
export function isReplaceOp(event: CandidateEvent): boolean {
  const op = event.surfaceOp;
  if (op === "replace") return true;
  return typeof op === "object" && op !== null && (op as { op?: unknown }).op === "replace";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 内容块数组里的纯文本。 */
export function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!isRecord(block)) return "";
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * 结果分类：成功 / 失败 / 未知。
 *
 * 只看**结构信号**，证据不足一律"未知"（按保留原文处理）：
 * - `message.isError === true`；
 * - 文本里的 `[exit code: N]`（N ≠ 0）；
 * - PTC 结果 JSON 的 `exitCode`；
 * - 文本以 `[stderr]` 开头或含 `[stderr]` 段。
 *
 * 不靠关键词猜测："error" / "failed" 这类词在正常输出里到处都是
 * （比如读一个讲错误码的文件），按词判会把成功结果错判成失败。
 */
export function classifyOutcome(message: unknown, content: unknown): Outcome {
  if (isRecord(message) && message.isError === true) return "failure";
  const text = textOfContent(content);
  if (text.length === 0) return "unknown";

  // `[exit code: N]`：宿主 bash 结果的固定尾注。
  const exit = /\[exit code:\s*(-?\d+)\]/.exec(text);
  if (exit !== null) return exit[1] === "0" ? "success" : "failure";

  // PTC 结果 JSON：`{ exitCode: 0 }` 之类。
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      const code = readExitCode(parsed);
      if (code !== undefined) return code === 0 ? "success" : "failure";
    } catch {
      // 不是 JSON，继续看别的信号。
    }
  }

  if (text.includes("[stderr]")) return "failure";
  return "unknown";
}

/** 递归找一个对象里的 `exitCode` 数字（只看前三层，避免深遍历外部数据）。 */
function readExitCode(value: unknown, depth = 0): number | undefined {
  if (depth > 3) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = readExitCode(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const direct = value.exitCode;
  if (typeof direct === "number" && Number.isInteger(direct)) return direct;
  for (const nested of Object.values(value)) {
    const found = readExitCode(nested, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * 从事件序列里挑出候选。
 *
 * 判据（全部满足）：
 * 1. `type === 'tool/result'`；
 * 2. `surfaceOp === 'append'`（排除官方 pruner / 宿主压缩产出的 replace 节点——
 *    它们的原文已被截断，`originalHash` 会记错）；
 * 3. `sourceEventSeqs` 恰好是一个整数，且指向一条 `tool/call` 事件；
 * 4. 该节点仍在当前 surface 上（未被别的 replace 遮蔽）；
 * 5. 所属轮次早于保留窗口。
 *
 * @param events 完整事件序列（日志顺序）。
 * @param keepRecentTurns 最近 N 个已结束的工具轮原样保留。
 */
export function selectCandidates(
  events: readonly CandidateEvent[],
  keepRecentTurns: number,
): Candidate[] {
  const bySeq = new Map<number, CandidateEvent>();
  for (const event of events) bySeq.set(event.seq, event);

  // 折叠出当前 surface：候选必须仍在模型可见序列里。
  const surface = new Set<number>();
  for (const event of events) {
    if (!SURFACE_TYPES.has(event.type)) continue;
    if (!isReplaceOp(event)) {
      surface.add(event.seq);
      continue;
    }
    const op = event.surfaceOp as { startSeq?: unknown; endSeq?: unknown };
    const start = op.startSeq;
    const end = op.endSeq ?? op.startSeq;
    if (typeof start !== "number" || typeof end !== "number") continue;
    // 被遮蔽的节点离开 surface；replace 事件自己留在 surface 上。
    const order = [...surface];
    const first = order.indexOf(start);
    const last = order.indexOf(end);
    if (first < 0 || last < first) continue;
    for (let index = first; index <= last; index += 1) surface.delete(order[index] as number);
    surface.add(event.seq);
  }

  // 每个轮次最后一条 tool/result 的 seq：保留窗口按"轮"算，不是按事件算。
  const lastResultByTurn = new Map<number, number>();
  const turnOfResult = new Map<number, number>();
  for (const event of events) {
    if (event.type !== "tool/result") continue;
    const src = event.sourceEventSeqs;
    if (!Array.isArray(src) || src.length !== 1 || typeof src[0] !== "number") continue;
    const call = bySeq.get(src[0]);
    if (call?.type !== "tool/call") continue;
    const turn = typeof call.data?.turn === "number" ? call.data.turn : 0;
    turnOfResult.set(event.seq, turn);
    lastResultByTurn.set(turn, event.seq);
  }
  // 保留窗口：最后 N 个有 tool/result 的轮次。
  const turnsWithResults = [...lastResultByTurn.keys()].sort((a, b) => a - b);
  const keepFrom = turnsWithResults.length - keepRecentTurns;
  const keptTurns = new Set(turnsWithResults.slice(Math.max(0, keepFrom)));

  const candidates: Candidate[] = [];
  for (const event of events) {
    if (event.type !== "tool/result") continue;
    if (event.surfaceOp !== "append") continue;
    if (!surface.has(event.seq)) continue;
    const src = event.sourceEventSeqs;
    if (!Array.isArray(src) || src.length !== 1 || typeof src[0] !== "number") continue;
    const callSeq = src[0];
    const call = bySeq.get(callSeq);
    if (call?.type !== "tool/call") continue;
    const turn = turnOfResult.get(event.seq) ?? 0;
    if (keptTurns.has(turn)) continue;

    const message = isRecord(event.data) ? event.data.message : undefined;
    const content = isRecord(message) ? message.content : undefined;
    candidates.push({
      seq: event.seq,
      callSeq,
      turn,
      content: Array.isArray(content) ? content : [],
      outcome: classifyOutcome(message, content),
      tool: typeof call?.data?.name === "string" ? call.data.name : "tool",
      args: call?.data?.arguments,
    });
  }
  return candidates;
}
