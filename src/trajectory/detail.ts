/**
 * 详情按需取数：只有用户展开某一条目时才读取原文。
 * 原文一律取会话日志里的事件；被 replace 遮蔽的原文同样从原始事件读回。
 */
import {
  blocksOf,
  data,
  messageOf,
  shadowRangeOf,
  surfaceOf,
  textOf,
  type RawEvent,
} from "./events.js";
import { ROLE_OVERHEAD, estimateText, estimateToolCall } from "./estimate.js";
import type { DetailView, TokenCount } from "./types.js";

function findEvent(events: readonly RawEvent[], seq: number): RawEvent | undefined {
  return events.find((event) => event.seq === seq);
}

/**
 * 某条被压缩遮蔽的原事件：读回它自己（日志只追加，原事件仍在）。
 * 遮蔽区间优先取 `compaction/*` 的 `shadowedRange`，旧数据才写在 replace 的 surfaceOp 上。
 */
function shadowedText(events: readonly RawEvent[], seq: number): string | undefined {
  for (const event of events) {
    const range = shadowRangeOf(event);
    if (range === undefined) continue;
    if (seq < range.start || seq > range.end) continue;
    const original = findEvent(events, seq);
    if (original) {
      const text = textOf(messageOf(original));
      return text.length > 0 ? text : JSON.stringify(original.data ?? null, null, 2);
    }
  }
  return undefined;
}

export interface DetailOptions {
  /**
   * 子调用 id：只在标签上标明这是哪个子调用。
   *
   * 取数仍按 seq 取这条事件自己的内容，不从父调用参数里切片段——
   * 早期文档声称会切片，实现并没有做，已按实际情况改写。
   */
  subCallId?: string;
}

/**
 * 调用的结果事件：`tool/result` 的 `message.toolCallId` / `message.source.callId`
 * 指回发起它的 `tool/call`。取最后一条，重复出现时以最新结果为准。
 */
function resultEventOf(events: readonly RawEvent[], callId: string): RawEvent | undefined {
  let found: RawEvent | undefined;
  for (const event of events) {
    if (event.type !== "tool/result") continue;
    const message = messageOf(event) as
      | { toolCallId?: string; source?: { callId?: string } }
      | undefined;
    const payload = data(event);
    const owner = payload.toolCallId ?? message?.toolCallId ?? message?.source?.callId;
    if (owner === callId) found = event;
  }
  return found;
}

/**
 * 结果进入模型上下文前的原始形态：优先取 `data.message.content` 的块结构（工具结果的
 * 多块内容在这里才有形状），没有消息再退回事件数据本身。
 */
function rawResultOf(event: RawEvent): string | undefined {
  const message = messageOf(event);
  const blocks = blocksOf(message);
  if (blocks.length > 0 && typeof message?.content !== "string")
    return JSON.stringify(blocks, null, 2);
  const payload = event.data ?? {};
  return Object.keys(payload).length > 0 ? JSON.stringify(payload, null, 2) : undefined;
}

export function buildDetail(
  events: readonly RawEvent[],
  seq: number,
  options: DetailOptions = {},
): DetailView | undefined {
  const event = findEvent(events, seq);
  if (!event) return undefined;
  const payload = event.data ?? {};
  const call = typeof payload.arguments === "string" ? payload.arguments : "";
  const name = typeof payload.name === "string" ? payload.name : "";
  // 调用类条目的 seq 是 `tool/call`，它自己没有结果：结果在同 callId 的 `tool/result` 上。
  // 只认“调用 → 结果”这一个方向，结果事件的详情仍是它自己。
  const callId = typeof payload.callId === "string" ? payload.callId : undefined;
  const outcome =
    event.type === "tool/call" && callId !== undefined ? resultEventOf(events, callId) : undefined;
  const message = outcome === undefined ? messageOf(event) : messageOf(outcome);
  const content = textOf(message);
  const view: DetailView = {
    kind: event.type,
    label: `${event.type} #${event.seq}`,
    tokens: { input: 0 },
  };
  if (typeof payload.arguments === "string") view.arguments = payload.arguments;
  else if (payload.arguments !== undefined)
    view.arguments = JSON.stringify(payload.arguments, null, 2);
  if (content.length > 0) view.result = content;
  if (options.subCallId !== undefined) view.label = `${view.label} · ${options.subCallId}`;
  view.raw = JSON.stringify(
    outcome === undefined
      ? { ...event, surfaceOp: surfaceOf(event).surfaceOp }
      : // 调用与结果一并给出：单看调用 JSON 解释不了“模型读到了什么”。
        {
          call: { ...event, surfaceOp: surfaceOf(event).surfaceOp },
          result: { ...outcome, surfaceOp: surfaceOf(outcome).surfaceOp },
        },
    null,
    2,
  );
  const shadowed = outcome === undefined ? shadowedText(events, seq) : undefined;
  if (shadowed !== undefined) {
    // 被压缩的只有“当前结果”，读回的原文才是模型最后看到的渲染结果。
    view.shadowed = shadowed;
    view.result = shadowed;
  }
  view.tokens = tokensOf(content, name, call);
  // 调用还没有结果：不拿调用事件本身顶替，参数已有独立标签页，这里如实显示“无结果”。
  if (event.type === "tool/call" && outcome === undefined) return view;
  // 原始结果就是承载结果的那条事件的内容块（调用条目取它的结果事件）。
  const raw = rawResultOf(outcome ?? event);
  if (view.result === undefined && raw !== undefined) view.result = raw;
  view.resultRaw = raw;
  return view;
}

/**
 * 条目占用：有文本时按文本估；调用类没有结果文本时按工具名 + 参数估。
 */
function tokensOf(content: string, name: string, call: string): TokenCount {
  return {
    input:
      content.length > 0 ? estimateText(content) + ROLE_OVERHEAD : estimateToolCall(name, call),
  };
}
