/**
 * 详情按需取数：只有用户展开某一条目时才读取原文。
 * 原文一律取会话日志里的事件；被 replace 遮蔽的原文同样从原始事件读回。
 */
import { blocksOf, messageOf, replaceRange, surfaceOf, textOf, type RawEvent } from "./events.js";
import { ROLE_OVERHEAD, estimateText, estimateToolCall } from "./estimate.js";
import type { DetailView } from "./types.js";

function findEvent(events: readonly RawEvent[], seq: number): RawEvent | undefined {
  return events.find((event) => event.seq === seq);
}

/** 某条被 replace 遮蔽的原事件：读回它自己（日志只追加，原事件仍在）。 */
function shadowedText(events: readonly RawEvent[], seq: number): string | undefined {
  for (const event of events) {
    const range = replaceRange(event);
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
  /** 子调用 id：从父调用参数里切出对应的那一段源码/参数。 */
  subCallId?: string;
}

export function buildDetail(
  events: readonly RawEvent[],
  seq: number,
  options: DetailOptions = {},
): DetailView | undefined {
  const event = findEvent(events, seq);
  if (!event) return undefined;
  const message = messageOf(event);
  const content = textOf(message);
  const view: DetailView = {
    kind: event.type,
    label: `${event.type} #${event.seq}`,
    tokens: { input: 0, output: 0 },
  };
  const payload = event.data ?? {};
  if (typeof payload.arguments === "string") view.arguments = payload.arguments;
  else if (payload.arguments !== undefined)
    view.arguments = JSON.stringify(payload.arguments, null, 2);
  if (content.length > 0) view.result = content;
  if (options.subCallId !== undefined) view.label = `${view.label} · ${options.subCallId}`;
  view.raw = JSON.stringify({ ...event, surfaceOp: surfaceOf(event).surfaceOp }, null, 2);
  const shadowed = shadowedText(events, seq);
  if (shadowed !== undefined) {
    view.shadowed = shadowed;
    delete view.result;
  }
  const call = typeof payload.arguments === "string" ? payload.arguments : "";
  const name = typeof payload.name === "string" ? payload.name : "";
  view.tokens = {
    input:
      content.length > 0 ? estimateText(content) + ROLE_OVERHEAD : estimateToolCall(name, call),
    output: 0,
  };
  const blocks = blocksOf(message);
  if (blocks.length === 0 && Object.keys(payload).length > 0) {
    view.result = JSON.stringify(payload, null, 2);
  }
  return view;
}
