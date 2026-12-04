/**
 * 行内条目的纯函数：条长口径、拍平、配色与行首 tag。
 *
 * 这里只放不依赖 React 的逻辑，视图只负责把结果绑到 JSX 上。
 * 条长口径刻意**不读 `tokens.output`**：该字段即将从契约里删除（恒为 0），
 * 读了它会让行内数字与归一化分母随契约变化而漂移。
 */
import type { ContextItem } from "../trajectory/types.js";

/** 条长上限（px）。 */
export const BAR_MAX = 52;
/** 条长归一化的下限：全是很短的条目时也按 10 归一，避免除零与条长乱跳。 */
export const BAR_FLOOR = 10;

/** 条目配色由 CSS 按 `data-tint` 给出（`--cc-color`），不在组件里解析颜色。 */
export type Tint = "user" | "inject" | "assistant" | "call" | "sub";

/**
 * 条目占用的统一口径：输入 token + 结果占用。
 * 行内数字与条长归一化的分母共用它，分子分母不会各算各的。
 */
export function itemTokens(item: ContextItem): number {
  return item.tokens.input + (item.resultTokens ?? 0);
}

/** 归一化分母：所有条目（含所有层级的子调用）里最大的条长，不低于下限。 */
export function maxItemTokens(items: readonly ContextItem[]): number {
  return Math.max(BAR_FLOOR, ...items.map((item) => itemTokens(item)));
}

/** 条长按对数刻度：一条 10k 的结和一条 10 的注入在同一屏上都看得见。 */
export function barWidth(tokens: number, max: number): number {
  if (tokens <= 0) return 1;
  const scaled = Math.log10(tokens + 1) / Math.log10(Math.max(max, BAR_FLOOR) + 1);
  return Math.max(2, Math.round(scaled * BAR_MAX));
}

/**
 * 深度优先完整拍平：子调用是递归结构，只展一层会把更深层悄悄丢掉。
 * 返回顺序与渲染顺序一致（父在前，子紧随其后）。
 */
export function flattenItems(items: readonly ContextItem[]): ContextItem[] {
  const flat: ContextItem[] = [];
  const walk = (list: readonly ContextItem[]): void => {
    for (const item of list) {
      flat.push(item);
      walk(item.children);
    }
  };
  walk(items);
  return flat;
}

/** 条目配色：调用 / 子调用 / 注入 / 用户各有专色，其余（助手、信息类、压缩类）归到助手色。 */
export function tintOf(item: ContextItem): Tint {
  const kind = item.kind;
  if (kind === "call" || kind === "sub" || kind === "inject" || kind === "user") return kind;
  return "assistant";
}

/**
 * 行首 tag 的文本：注入类显示注入名（agent-instructions 等），
 * 工具调用与子调用显示工具名（bash / read …）。没有就不显示。
 */
export function tagText(item: ContextItem): string | undefined {
  if (item.kind === "inject" || item.kind === "call" || item.kind === "sub") return item.tool;
  return undefined;
}
