/**
 * 详情“结果”tab 的两段内容：渲染结果与原始结果。
 *
 * 顺序与取舍放在这里，视图只按结果渲染；两段都按纯文本放进 `<pre>`，不当 HTML。
 */
import type { DetailView } from "../trajectory/types.js";

/** 一段结果：缺失时 `text` 为 undefined、`missing` 为 true。 */
export interface ResultSection {
  part: "rendered" | "raw";
  text: string | undefined;
  missing: boolean;
}

/**
 * 结果的两栏，与工具轨迹的“原始结果 / 渲染结果”一致，只是顺序相反：
 * 渲染结果（模型实际读到的纯文本）在前，原始结果（进入上下文前的结构）在后。
 */
export function resultPairOf(detail: DetailView): [ResultSection, ResultSection] {
  const rendered = detail.result;
  const raw = detail.resultRaw;
  const hasRendered = rendered !== undefined && rendered.length > 0;
  const hasRaw = raw !== undefined && raw.length > 0;
  return [
    { part: "rendered", text: hasRendered ? rendered : undefined, missing: !hasRendered },
    { part: "raw", text: hasRaw ? raw : undefined, missing: !hasRaw },
  ];
}

/** 两段都缺失时，视图显示“没有结果文本”。 */
export function isEmptyPair(pair: readonly ResultSection[]): boolean {
  return pair.every((section) => section.missing);
}
