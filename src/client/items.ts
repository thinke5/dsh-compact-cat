/**
 * 行内条目的纯函数：条长口径、拍平、配色与行首 tag。
 *
 * 这里只放不依赖 React 的逻辑，视图只负责把结果绑到 JSX 上。
 * 条长口径刻意**不读 `tokens.output`**：该字段即将从契约里删除（恒为 0），
 * 读了它会让行内数字与归一化分母随契约变化而漂移。
 */
import type { ContextItem } from "../trajectory/types.js";
import type { LocaleKey } from "./locales.js";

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

/**
 * 行首签名：把 `label` 里与标签重复的工具名前缀剥掉。
 *
 * 服务端的 `labelOf` 产出 `read /path/a.ts`（工具名 + 描述），而行首已经有了一个
 * `read` 标签，不剥的话同一行会出现两遍工具名。只剥"工具名 + 空白"这一种前缀：
 * 剥完为空（签名就是工具名本身）或工具名只是子串（`reading /a`）时保留原文。
 *
 * 注入类的标签是 `agent-instructions` 这类注入名，而签名是"时间上下文"这类人话，
 * 两者本来就不同，原样保留。
 */
export function signatureOf(item: ContextItem): string {
  if (item.kind !== "call" && item.kind !== "sub") return item.label;
  const tool = item.tool;
  if (tool === undefined || tool.length === 0) return item.label;
  const prefix = `${tool} `;
  if (!item.label.startsWith(prefix)) return item.label;
  const rest = item.label.slice(prefix.length).trimStart();
  return rest.length > 0 ? rest : item.label;
}

/**
 * 处理结果的单字标记：留 / 摘 / 删。
 *
 * 单字是为了在一行里挤得下：行首已经有工具名与签名，再长就挤掉签名了。
 * 调用本身与它的结果可能被分开处理（调用还在、结果被剪掉），此时按更"重"的那一侧标：
 * 删 > 摘 > 留。
 *
 * `restored`（曾被压缩、已恢复回原文）按"留"显示：模型现在看到的就是原文，
 * 标成"删"会让人以为原文没了。
 */
export type FateMark = "留" | "摘" | "删";

const FATE_RANK: Record<ContextItem["fate"] & string, number> = {
  extract: 1,
  prune: 2,
  restored: 0,
};

const FATE_TITLE_KEYS = {
  留: "fate.keep",
  摘: "fate.extract",
  删: "fate.prune",
} as const satisfies Record<FateMark, LocaleKey>;

export function fateMark(item: ContextItem): FateMark {
  const own = item.fate === undefined ? 0 : FATE_RANK[item.fate];
  const result = item.resultFate === undefined ? 0 : FATE_RANK[item.resultFate];
  return (["留", "摘", "删"] as const)[Math.max(own, result)] ?? "留";
}

/** 标记对应的悬停说明文案键；标记本身是单字，说清含义只能靠 title。 */
export function fateTitleKey(mark: FateMark): LocaleKey {
  return FATE_TITLE_KEYS[mark];
}

/**
 * fate 原值 → 说明文案键。
 *
 * 与 `fateTitleKey` 的区别：行内标记只有三个单字（`restored` 归入"留"），
 * 但详情区要能说出"已恢复"这层意思——否则用户看不到原文为什么又回来了。
 */
const FATE_KEYS = {
  extract: "fate.extract",
  prune: "fate.prune",
  restored: "fate.restored",
} as const satisfies Record<NonNullable<ContextItem["fate"]>, LocaleKey>;

export function fateKeyOf(fate: NonNullable<ContextItem["fate"]>): LocaleKey {
  return FATE_KEYS[fate];
}
