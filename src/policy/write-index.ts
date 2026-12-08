/**
 * 写入判定：某个路径在这之后是否被**成功**写过。
 *
 * `read/stale` 靠它判断"这份读取已过期"。判据必须是结构化的，不能猜：
 *
 * 1. 工具名在白名单里（`WRITE_TOOLS`）。名录来自宿主实测
 *    （`@deepseek-ai/dsh-tool-fs` 的 `write` / `edit` / `apply_patch`、
 *    `@deepseek-ai/dsh-tool-str-replace-editor` 的 `str_replace_editor`）；
 * 2. 那条调用**成功**（`classifyOutcome` 不是 `failure`）。失败的写入没改文件，
 *    拿它当"已更新"会让模型丢失唯一的旧版本；
 * 3. 目标文件路径与读取路径**逐字符相等**（不归一化，与 identity 同一纪律：
 *    归一化会把两个不同文件当成同一份）。
 *
 * 纯函数：不依赖宿主、不读时钟。
 */
import { classifyOutcome, textOfContent, type CandidateEvent } from "./candidate.js";

/**
 * 会改写文件的工具。
 *
 * ⚠️ 这是**白名单**，不是黑名单：宁可漏判（不压旧读取）也不误判（压掉唯一副本）。
 * 新增写入类工具时必须补进来，否则 `read/stale` 对它失效。
 */
export const WRITE_TOOLS: readonly string[] = ["write", "edit", "apply_patch", "str_replace_editor"];

/** 写入类工具的产物是否需要"路径之后有写入"这个判断（`read` 专用）。 */
export function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.includes(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 从调用参数里取目标路径（与 `pathIdentityOf` 同口径：`file_path` / `path`）。 */
export function writePathOf(args: unknown): string | undefined {
  const parsed = (() => {
    if (typeof args === "string") {
      try {
        return JSON.parse(args) as unknown;
      } catch {
        return undefined;
      }
    }
    return args;
  })();
  if (!isRecord(parsed)) return undefined;
  for (const key of ["file_path", "path"] as const) {
    const value = parsed[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** 事件序列里按 seq 取调用与结果所需的最小形状。 */
export interface WriteScanEvent extends CandidateEvent {
  data?: Record<string, unknown>;
  surfaceOp?: unknown;
  sourceEventSeqs?: unknown;
}

/**
 * 构造 `pathWrittenAfter` 查询函数。
 *
 * 一次扫描建索引，之后按 (path, seq) 查——策略层每轮会对每条 read 候选问一次，
 * 逐次全量扫事件会让 pass 变成 O(n²)。
 *
 * `afterSeq` 用**严格大于**：同一 seq 的读取不算"之后的写入"。
 */
export function buildPathWriteIndex(events: readonly WriteScanEvent[]): (path: string, afterSeq: number) => boolean {
  /** path → 成功写入的 seq 列表（升序）。 */
  const written = new Map<string, number[]>();
  const bySeq = new Map<number, WriteScanEvent>();
  for (const event of events) bySeq.set(event.seq, event);

  for (const event of events) {
    if (event.type !== "tool/call") continue;
    const name = typeof event.data?.name === "string" ? event.data.name : "";
    if (!isWriteTool(name)) continue;
    const path = writePathOf(event.data?.arguments);
    if (path === undefined) continue;

    // 找这条 call 的结果：surface 上的 tool/result 用 sourceEventSeqs 指回来。
    const result = events.find(
      (other) =>
        other.type === "tool/result" &&
        Array.isArray(other.sourceEventSeqs) &&
        other.sourceEventSeqs.length === 1 &&
        other.sourceEventSeqs[0] === event.seq,
    );
    // 没有结果的写入（还在飞 / 被中断）不算成功写入。
    if (result === undefined) continue;
    const message = isRecord(result.data) ? result.data.message : undefined;
    const content = isRecord(message) ? message.content : undefined;
    if (classifyOutcome(message, content) === "failure") continue;
    // 明确写着失败的也没有：文本里带 `[stderr]` 之类的已在 classifyOutcome 里覆盖。

    const list = written.get(path) ?? [];
    list.push(event.seq);
    written.set(path, list);
  }
  for (const list of written.values()) list.sort((a, b) => a - b);

  return (path: string, afterSeq: number): boolean => {
    const list = written.get(path);
    if (list === undefined) return false;
    // 二分：找第一条 > afterSeq 的记录。
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((list[mid] as number) <= afterSeq) low = mid + 1;
      else high = mid;
    }
    return low < list.length;
  };
}

export { textOfContent };
