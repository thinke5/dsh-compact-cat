/**
 * 详情头里显示的条目名。
 *
 * 条目 label 可能是一大段正文（截图里那条工具调用的 label 就是整段助手文字），
 * 也可能带换行；详情头是单行区域，这里只留一行、压掉多余空白。
 * 清空后回退到详情标题，避免详情头变成一行空白。
 */
export function detailHead(label: string | undefined, fallback: string): string {
  const line = (label ?? "").replace(/\s+/g, " ").trim();
  return line.length > 0 ? line : fallback;
}
