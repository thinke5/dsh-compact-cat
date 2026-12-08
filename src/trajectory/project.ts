/**
 * 把会话事件投影成“轮次 → 工具 / 注入 → 子调用”的上下文树。
 * 纯函数：不读时钟、不访问磁盘、不做任何压缩；同样的输入永远得到同样的输出。
 *
 * 口径：
 * - 进入模型可见上下文的是消息事件（system/user/developer/assistant、tool/result）与工具调用事件
 *   （tool/call、tool/ptc-dispatch）；job 等纯信息事件只留在日志里。
 * - 带 `surfaceOp: replace` 的工件把被替换的原始工件从模型可见视图中移除，原文仍留在日志里。
 * - 本轮第 1 个 step 内的 surface 工件计入“起点可见”（系统提示词 + 工具 schema + 历史），
 *   之后 step 的工件计入“本轮新增”。
 */
import {
  textOf,
  blocksOf,
  messageOf,
  oneLine,
  isReplace,
  shadowRangeOf,
  shadowingOf,
  isCompaction,
  fatesOf,
  data,
  type Fate,
  type RawEvent,
  type RawMessage,
} from "./events.js";
import { estimateMessage, estimateText, estimateToolCall } from "./estimate.js";
import type {
  ContextItem,
  Decision,
  ItemDecision,
  ShadowedSegment,
  SystemCost,
  TokenCount,
  TrajectorySnapshot,
  TurnNode,
} from "./types.js";

export interface ProjectOptions {
  /** 只保留最近 N 轮；其余在首屏之前，通过“加载更早”再取。 */
  recentTurns?: number;
  /** 每条消息的宿主计量（事件 seq → token），有则替代估算。 */
  meter?: ReadonlyMap<number, number>;
  /**
   * 工作区根目录：行首签名里的绝对路径去掉这个前缀。
   * 不传时路径原样显示。
   */
  cwd?: string;
}

const SURFACE_TYPES = new Set([
  "compaction/summary",
  "compaction/prune",
  "system/message",
  "user/message",
  "developer/message",
  "assistant/message",
  "tool/call",
  "tool/result",
  "tool/ptc-dispatch",
]);

/**
 * 骨架阶段的唯一策略：投影层不调用策略表，全部记为 defer。
 *
 * 这里**不是**"没有压缩"：二期已经会在 `agent/turn-stopping` 里真的改写入。
 * 区别在于投影层是纯函数、被每轮轮询调用，不同步跑策略表（策略要看完整候选
 * 集合与 survivor gate，那是触发层的事）。所以这里的判定只能如实说
 * "投影层不预跑策略"，不能冒充成"压缩未启用"。
 *
 * 真实处理结果不从 `policy` 读，而是由 `fate`（从 `surfaceOp` 归并出的压缩事实）
 * 表达；面板的「本条命中的策略」正是这样分工的。
 */
export const NOOP_POLICY = "noop/keep";
const NOOP_DECISION: Decision = {
  action: "defer",
  reason: "投影层不预跑策略：真实处理结果见“处理结果”，该工具可能应用的策略见下方清单",
};

export function decide(): ItemDecision {
  return { policy: NOOP_POLICY, decision: NOOP_DECISION };
}

interface TurnState {
  turn: number;
  items: ContextItem[];
  firstStep: number | undefined;
  sawUser: boolean;
  /** 本轮工件中被压缩掉的 token 合计，用于从“累计可见”里扣掉。 */
  removed: number;
}

interface CallState {
  item: ContextItem;
  turn: number;
  children: Map<string, ContextItem>;
}

/**
 * 压缩会把一段目标工件从模型可见视图中移除；原文仍留在日志里。
 * 区间优先取宿主计量事件（`compaction/summary|prune` 的 `shadowedRange`），
 * 旧数据把区间写在 replace 自己的 `surfaceOp` 上，也一并认。
 */
/** 一次压缩的归并键：同一区间的计量事件与随后的 replace 属于同一次压缩。 */
function shadowKey(range: { start: number; end: number }): string {
  return `${range.start}-${range.end}`;
}

/** 一段被压缩区间的原始 token；用来让“本轮新增”与“累计可见”对账。 */
function rangeTokens(
  events: readonly RawEvent[],
  meter: ProjectOptions["meter"],
  seqs: readonly number[],
): number {
  let total = 0;
  for (const seq of seqs) {
    const event = events[seq];
    if (event === undefined) continue;
    total += tokensOf(event, meter).input;
  }
  return total;
}

function turnOf(event: RawEvent, current: number): number {
  const value = data(event).turn;
  return typeof value === "number" ? value : current;
}

/** 最近一次 request/header 的工具 schema 成本。 */
function toolsOf(events: readonly RawEvent[]): { name: string; tokens: number }[] {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.type !== "request/header") continue;
    const header = data(event).header as Record<string, unknown> | undefined;
    const tools = header?.tools;
    if (!Array.isArray(tools)) return [];
    return tools.flatMap((tool) => {
      const record = tool as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name : undefined;
      if (name === undefined) return [];
      const description = typeof record.description === "string" ? record.description : "";
      const schema = JSON.stringify(record.parameters ?? record.inputSchema ?? {});
      return [{ name, tokens: estimateToolCall(name, description + schema) }];
    });
  }
  return [];
}

function titleOf(events: readonly RawEvent[]): string | undefined {
  let title: string | undefined;
  for (const event of events) {
    if (event.type !== "session/title") continue;
    const value = data(event).title;
    if (typeof value === "string" && value.length > 0) title = value;
  }
  return title;
}

function metaOf(events: readonly RawEvent[]): TrajectorySnapshot["session"] {
  let provider: string | undefined;
  let model: string | undefined;
  let contextWindow: number | undefined;
  for (const event of events) {
    if (event.type !== "request/context") continue;
    const payload = data(event);
    if (typeof payload.provider === "string") provider = payload.provider;
    if (typeof payload.model === "string") model = payload.model;
    if (typeof payload.contextWindow === "number") contextWindow = payload.contextWindow;
  }
  return { id: "", title: titleOf(events) ?? "", provider, model, contextWindow };
}

function tokensOf(event: RawEvent, meter: ProjectOptions["meter"]): TokenCount {
  const measured = meter?.get(event.seq);
  if (measured !== undefined) return { input: measured };
  const message = messageOf(event);
  const text = textOf(message);
  const calls = blocksOf(message).filter((block) => block.type === "tool-call");
  const callTokens = calls.reduce(
    (sum, block) => sum + estimateToolCall(block.name ?? "", block.arguments ?? ""),
    0,
  );
  return { input: callTokens + (text.length > 0 ? estimateMessage(text) : 0) };
}

/** 一个工件在树上的定位：它属于哪个调用、哪个子调用。 */
interface Placement {
  callId?: string;
  subCallId?: string;
}

function placementOf(event: RawEvent): Placement {
  const payload = data(event);
  if (event.type === "tool/call") {
    return typeof payload.callId === "string" ? { callId: payload.callId } : {};
  }
  if (event.type === "tool/result") {
    // tool/result 把接口包在 message 里，调用号记在 message.source.callId / message.toolCallId。
    const message = messageOf(event) as (RawMessage & { source?: { callId?: string } }) | undefined;
    const callId = payload.toolCallId ?? message?.toolCallId ?? message?.source?.callId;
    return typeof callId === "string" ? { callId } : {};
  }
  if (event.type === "tool/ptc-dispatch") {
    const root = typeof payload.rootCallId === "string" ? payload.rootCallId : undefined;
    const parent = typeof payload.parentCallId === "string" ? payload.parentCallId : root;
    const sub = typeof payload.subCallId === "string" ? payload.subCallId : undefined;
    return { callId: parent ?? root, subCallId: sub };
  }
  return {};
}

function callArguments(event: RawEvent): string {
  const payload = data(event);
  const args = payload.arguments;
  if (typeof args === "string") return args;
  return args === undefined ? "" : JSON.stringify(args);
}

/**
 * 去掉工作区前缀：`read` / `edit` 这类工具的参数是绝对路径，
 * 一行里最占地方的就是它，而工作区前缀对看列表的人没有信息量。
 *
 * 只剥「工作区根 + 分隔符」这一种前缀，且要求剩下非空；工作区外的路径、
 * 只是前缀相同但不在其下的路径（`…-cat-2`）一律原样保留。
 */
export function shortenPath(path: string, cwd: string | undefined): string {
  if (cwd === undefined || cwd.length === 0) return path;
  const root = cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
  if (root.length === 0) return path;
  if (path === root) return ".";
  const prefix = `${root}/`;
  if (!path.startsWith(prefix)) return path;
  const rest = path.slice(prefix.length);
  return rest.length > 0 ? rest : path;
}

/** 从调用参数里取出一行签名：run_code 用 description，其余用路径或命令。 */
function describeCall(tool: string, args: string, cwd: string | undefined): string {
  let parsed: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(args);
    parsed = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }
  const pick = (key: string): string | undefined => {
    const value = parsed?.[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  // 路径类的键才缩写：`command` / `pattern` / `description` 里的斜杠不是路径。
  const path = pick("file_path") ?? pick("path");
  return (
    pick("description") ??
    (path === undefined ? undefined : shortenPath(path, cwd)) ??
    pick("command") ??
    pick("pattern") ??
    tool
  );
}

function labelOf(tool: string, args: string, cwd: string | undefined): string {
  const described = describeCall(tool, args, cwd);
  return described === tool ? tool : `${tool} ${described}`;
}

function userLabel(text: string): string {
  return oneLine(text, 60);
}

/** 注入消息的短标签：从 source.kind 或内容前缀推断。 */
function injectLabel(event: RawEvent, text: string): { kind: string; label: string } {
  const source = messageOf(event)?.source;
  const kind = typeof source?.kind === "string" ? source.kind : "inject";
  const known: Record<string, string> = {
    "agent-instructions": "AGENTS.md 工作区指令",
    "runtime-context": "运行环境快照",
    "skill-catalog": "可用技能",
    "time-context": "时间上下文",
    "subagent-result": "子 agent 结果",
  };
  return { kind, label: known[kind] ?? `${kind} · ${oneLine(text, 24)}` };
}

interface BuildState {
  events: readonly RawEvent[];
  replaced: Set<number>;
  /** 每条压缩/替换事件遮蔽了哪些 seq（surface 折叠结果，只算一次）。 */
  shadowed: Map<number, number[]>;
  /** 每个被压缩掉的 seq 最终的处理结果（摘 / 删 / 恢复），按最后写下的那次压缩算。 */
  fates: Map<number, Fate>;
  meter: ProjectOptions["meter"];
  /** 工作区根目录：签名里的绝对路径去掉这个前缀。 */
  cwd: string | undefined;
  calls: Map<string, CallState>;
  turns: Map<number, TurnState>;
  order: number[];
  compactions: number;
  calls_count: number;
  subs_count: number;
  /** 已计过的压缩区间：同一区间的计量事件与 replace 只算一次。 */
  countedShadows: Set<string>;
}

function ensureTurn(state: BuildState, turn: number): TurnState {
  const existing = state.turns.get(turn);
  if (existing) return existing;
  const created: TurnState = { turn, items: [], firstStep: undefined, sawUser: false, removed: 0 };
  state.turns.set(turn, created);
  state.order.push(turn);
  return created;
}

function findCall(state: BuildState, turn: TurnState, callId: string): CallState | undefined {
  const found = state.calls.get(callId);
  if (found && found.turn === turn.turn) return found;
  return undefined;
}

function makeItem(
  event: RawEvent,
  kind: ContextItem["kind"],
  label: string,
  tokens: TokenCount,
  extra: Partial<ContextItem> = {},
): ContextItem {
  return {
    id: `${event.type}:${event.seq}`,
    ref: { seq: event.seq },
    kind,
    label,
    visible: true,
    tokens,
    children: [],
    ...extra,
  };
}

function messageKind(event: RawEvent): {
  kind: ContextItem["kind"];
  inject?: { kind: string; label: string };
} {
  if (event.type === "system/message") return { kind: "assistant" };
  if (event.type === "developer/message") return { kind: "inject" };
  if (event.type === "assistant/message") return { kind: "assistant" };
  const source = messageOf(event)?.source;
  const sourceKind = typeof source?.kind === "string" ? source.kind : "user";
  return sourceKind === "user" ? { kind: "user" } : { kind: "inject" };
}

/** 把一条 surface 消息工件挂到树上。 */
function attachMessage(state: BuildState, event: RawEvent, turn: TurnState): void {
  const message = messageOf(event);
  const text = textOf(message);
  const tokens = tokensOf(event, state.meter);
  const placement = placementOf(event);
  const parent =
    placement.callId === undefined ? undefined : findCall(state, turn, placement.callId);
  const tool = typeof data(event).name === "string" ? (data(event).name as string) : undefined;

  const kind = messageKind(event);
  let item: ContextItem;
  if (event.type === "tool/result" && placement.callId !== undefined) {
    if (parent) {
      parent.item.resultTokens = tokens.input;
      parent.item.isError = message?.isError === true;
      // 结果被替换只影响结果本身；调用条目仍可见，详情里单独标出结果已压缩。
      if (state.replaced.has(event.seq)) {
        parent.item.resultShadowed = {
          ref: { seq: event.seq, callId: placement.callId },
          tokens,
          isError: message?.isError === true,
        };
        parent.item.resultFate = state.fates.get(event.seq);
      }
    }
    return;
  }
  if (kind.kind === "user") {
    item = makeItem(event, "user", userLabel(text), tokens);
    turn.sawUser ||= true;
  } else if (kind.kind === "inject") {
    const inject = injectLabel(event, text);
    item = makeItem(event, "inject", inject.label, tokens, { tool: inject.kind });
  } else if (event.type === "tool/result") {
    // 找不到对应调用的结果（例如调用不在已加载范围）单独成条，按工具名标注。
    item = makeItem(event, "call", tool ? `${tool} 结果` : "工具结果", tokens, {
      tool: "tool",
      isError: message?.isError === true,
    });
    item.label = oneLine(text, 48) || item.label;
  } else {
    // 只有工具调用、没有正文的助手消息不该被当成“助手输出”：它只是调用的载体。
    const onlyCalls =
      text.length === 0 && blocksOf(message).some((block) => block.type === "tool-call");
    item = makeItem(event, "assistant", oneLine(text, 48) || "（仅工具调用）", tokens, {
      toolCallOnly: onlyCalls || undefined,
    });
  }
  if (event.type !== "system/message") turn.items.push(item);
}

function attachCall(state: BuildState, event: RawEvent, turn: TurnState): void {
  const payload = data(event);
  const callId = typeof payload.callId === "string" ? payload.callId : undefined;
  const tool = typeof payload.name === "string" ? payload.name : "tool";
  if (callId === undefined) return;
  const args = callArguments(event);
  const item: ContextItem = {
    id: `${event.type}:${event.seq}`,
    ref: { seq: event.seq, callId },
    kind: "call",
    tool,
    label: labelOf(tool, args, state.cwd),
    visible: !state.replaced.has(event.seq),
    tokens: tokensOf(event, state.meter),
    children: [],
  };
  if (!item.visible) {
    item.shadowed = [{ ref: item.ref, tokens: item.tokens, isError: false }];
    item.fate = state.fates.get(event.seq);
  }
  const record: CallState = { item, turn: turn.turn, children: new Map() };
  state.calls.set(callId, record);
  state.calls_count += 1;
  turn.items.push(item);
}

function attachSub(state: BuildState, event: RawEvent, turn: TurnState): void {
  const placement = placementOf(event);
  const parent =
    placement.callId === undefined ? undefined : findCall(state, turn, placement.callId);
  const subCallId = placement.subCallId;
  if (!parent || subCallId === undefined || parent.children.has(subCallId)) return;
  const payload = data(event);
  const tool = typeof payload.name === "string" ? payload.name : "sub";
  const args = callArguments(event);
  const child: ContextItem = {
    id: `${parent.item.id}>${subCallId}`,
    ref: { seq: event.seq, callId: placement.callId, subCallId },
    kind: "sub",
    tool,
    label: labelOf(tool, args, state.cwd),
    visible: !state.replaced.has(event.seq),
    tokens: tokensOf(event, state.meter),
    isError: payload.isError === true,
    children: [],
  };
  if (!child.visible) {
    child.shadowed = [{ ref: child.ref, tokens: child.tokens, isError: child.isError === true }];
    child.fate = state.fates.get(event.seq);
  }
  parent.children.set(subCallId, child);
  parent.item.children.push(child);
  state.subs_count += 1;
}

/** 遍历事件，把每个 surface 工件挂到对应的轮次与调用下。 */
function collect(state: BuildState): void {
  let currentTurn = 0;
  for (const event of state.events) {
    const turnNumber = collectEvent(state, event, currentTurn);
    if (turnNumber !== undefined) currentTurn = turnNumber;
  }
}

/** 处理一条事件，返回新的当前轮次。 */
function collectEvent(state: BuildState, event: RawEvent, currentTurn: number): number | undefined {
  const turnNumber = turnOf(event, currentTurn);
  if (event.type === "turn/start") {
    ensureTurn(state, turnNumber);
    return turnNumber;
  }
  if (event.type === "step/start") {
    const turn = ensureTurn(state, turnNumber);
    const step = data(event).step;
    if (turn.firstStep === undefined && typeof step === "number") turn.firstStep = step;
    return turnNumber;
  }
  if (isReplace(event) || isCompaction(event)) {
    const seqs = state.shadowed.get(event.seq);
    const range = shadowRangeOf(event);
    if (seqs !== undefined && range !== undefined) {
      // 按区间归并：宿主先写计量事件、再写同区间的 replace，这是同一次压缩，
      // 只计一次数、只扣一次 token。按事件 seq 去重永远命中不了（两条事件 seq 不同）。
      const key = shadowKey(range);
      if (!state.countedShadows.has(key)) {
        state.countedShadows.add(key);
        state.compactions += 1;
        const turn = ensureTurn(state, turnNumber);
        turn.removed += rangeTokens(state.events, state.meter, seqs);
      }
    }
    // 压缩摘要本身是模型可见的一条消息，继续往下挂到树上。
    if (!isCompaction(event)) return turnNumber;
  }
  if (!SURFACE_TYPES.has(event.type)) return undefined;
  // 轮次编号可能从 0 开始：0 是合法轮次，不能当"还没进任何轮次"丢弃。
  const turn = ensureTurn(state, turnNumber);
  attachEvent(state, event, turn);
  return turnNumber;
}

function attachEvent(state: BuildState, event: RawEvent, turn: TurnState): void {
  const placement = placementOf(event);
  if (event.type === "tool/call") {
    attachCall(state, event, turn);
    return;
  }
  if (event.type === "tool/ptc-dispatch") {
    attachSub(state, event, turn);
    return;
  }
  if (placement.subCallId !== undefined && placement.callId !== undefined) {
    // 子调用的结果仍记在父结果里，这里只补子调用条目上的状态。
    const parent = findCall(state, turn, placement.callId);
    const child = parent?.children.get(placement.subCallId);
    if (child) {
      child.isError = messageOf(event)?.isError === true || child.isError === true;
      return;
    }
  }
  attachMessage(state, event, turn);
}

/** 轮次层级：起点可见、本轮新增、累计可见。 */
function summarizeTurns(state: BuildState, systemTokens: number): TurnNode[] {
  let running = systemTokens;
  const turns: TurnNode[] = [];
  for (const number of state.order) {
    const turn = state.turns.get(number);
    if (!turn) continue;
    const items = decideAll(turn.items);
    const grew = items.reduce((total, item) => total + item.tokens.input + sumResults(item), 0);
    const openTokens = running;
    const node: TurnNode = {
      turn: turn.turn,
      note: items.find((item) => item.kind === "user")?.label ?? "",
      openTokens,
      items,
      grewTokens: grew,
      // 压缩发生在本轮时，结束时模型可见的量要扣掉被遮蔽的原文。
      closeTokens: Math.max(0, openTokens + grew - turn.removed),
    };
    running = node.closeTokens;
    turns.push(node);
  }
  return turns;
}

/** 调用类条目的结果 token 与调用本身的参数 token 分开累计。 */
function sumResults(item: ContextItem): number {
  const own = item.resultTokens ?? 0;
  return (
    own + item.children.reduce((total, child) => total + child.tokens.input + sumResults(child), 0)
  );
}

/** 给调用与子调用挂上策略判定：投影层不跑策略表，一律挂 noop/keep → defer。 */
function decideAll(items: ContextItem[]): ContextItem[] {
  const visit = (item: ContextItem): ContextItem => {
    const next = item.kind === "call" || item.kind === "sub" ? { ...item, policy: decide() } : item;
    return next.children.length === 0 ? next : { ...next, children: next.children.map(visit) };
  };
  return items.map(visit);
}

/**
 * 统计“未覆盖”的候选：所有 defer 判定。
 *
 * 判定直接读条目上已挂的 `policy`（`decideAll` 挂的），不再重新调 `decide()`：
 * 一旦判定变成有状态或有代价，列表显示与统计就会分叉。
 */
function deferStat(items: readonly ContextItem[]): TrajectorySnapshot["defer"] {
  const byTool = new Map<string, { count: number; tokens: number }>();
  let count = 0;
  let tokens = 0;
  const visit = (item: ContextItem): void => {
    if (item.policy?.decision.action === "defer") {
      const tool = item.tool ?? item.kind;
      const amount = item.tokens.input + (item.resultTokens ?? 0);
      count += 1;
      tokens += amount;
      const row = byTool.get(tool) ?? { count: 0, tokens: 0 };
      row.count += 1;
      row.tokens += amount;
      byTool.set(tool, row);
    }
    for (const child of item.children) visit(child);
  };
  for (const item of items) visit(item);
  return { count, tokens, byTool: [...byTool].map(([tool, row]) => ({ tool, ...row })) };
}

/** 只保留最近 N 轮；N 为 0 或负数表示全部。 */
function windowTurns(
  turns: TurnNode[],
  recentTurns: number | undefined,
): { visible: TurnNode[]; earlier: number } {
  if (recentTurns === undefined || recentTurns <= 0 || turns.length <= recentTurns) {
    return { visible: turns, earlier: 0 };
  }
  const cut = turns.length - recentTurns;
  return { visible: turns.slice(cut), earlier: cut };
}

export function projectTrajectory(
  events: readonly RawEvent[],
  options: ProjectOptions = {},
): TrajectorySnapshot {
  // surface 折叠只做一次：遮蔽集合与处理结果都从它派生，避免重复折叠与口径分叉。
  const fold = shadowingOf(events);
  const state: BuildState = {
    events,
    replaced: new Set([...fold.shadowed.values()].flat()),
    shadowed: fold.shadowed,
    fates: fatesOf(events),
    meter: options.meter,
    cwd: options.cwd,
    calls: new Map(),
    turns: new Map(),
    order: [],
    compactions: 0,
    calls_count: 0,
    subs_count: 0,
    countedShadows: new Set(),
  };
  collect(state);
  const system: SystemCost = {
    // 只含系统提示词。首轮的 developer/message（工具增量等）仍作为条目挂在树上，
    // 所以不能再算进底噪：两处都算会让首轮 closeTokens 与 totalTokens 系统性高估。
    tokens: firstStepTokens(events, options.meter),
    tools: toolsOf(events),
  };
  const { visible, earlier } = windowTurns(
    summarizeTurns(state, system.tokens),
    options.recentTurns,
  );
  const items = visible.flatMap((turn) => turn.items);
  const flat = items.flatMap((item) => [item, ...item.children]);
  return {
    session: metaOf(events),
    system,
    turns: visible,
    turnCount: visible.length,
    earlierTurns: earlier,
    compactions: state.compactions,
    // 统计口径统一为"已加载窗口"：calls/subs 也只算窗口内的，
    // 否则 turns=1 时会出现 calls 是全会话、items 只有最后一轮的自相矛盾。
    stats: {
      calls: flat.filter((item) => item.kind === "call").length,
      subs: flat.filter((item) => item.kind === "sub").length,
      items: flat.length,
      totalTokens: visible.at(-1)?.closeTokens ?? system.tokens,
    },
    defer: deferStat(items),
    measurement: options.meter === undefined ? "estimate" : "meter",
  };
}

/** 本轮第 1 个 step 之前的系统提示词成本，作为所有轮次的起点底噪。 */
function firstStepTokens(events: readonly RawEvent[], meter: ProjectOptions["meter"]): number {
  for (const event of events) {
    if (event.type !== "system/message") continue;
    return tokensOf(event, meter).input;
  }
  return 0;
}

export { blocksOf, estimateText };
export type { ShadowedSegment };
