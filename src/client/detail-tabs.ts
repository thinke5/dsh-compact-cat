/**
 * 详情区的 tab 清单与默认选中项（纯数据，组件只负责绑定）。
 *
 * 默认选"结果"：点开一条条目，多半是想看模型实际读到的内容；
 * 键值摘要（seq / 策略判定 / token）放在后面，需要时再切。
 */
import type { LocaleKey } from "./locales.js";

export type DetailTab = "detail" | "args" | "raw" | "result" | "policy";

/** tab 键与文案键，顺序即界面上的排列顺序。 */
export const DETAIL_TABS: readonly (readonly [DetailTab, LocaleKey])[] = [
  ["detail", "detail.tab.detail"],
  ["args", "detail.tab.args"],
  ["raw", "detail.tab.raw"],
  ["result", "detail.tab.result"],
  ["policy", "detail.tab.policy"],
];

/** 打开详情时默认选中的 tab。 */
export const DEFAULT_DETAIL_TAB: DetailTab = "result";
