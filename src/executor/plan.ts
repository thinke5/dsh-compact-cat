/**
 * 把过完 gate 的决策转成执行器能吃的计划。
 *
 * 关键点：**`drop` / `seal` 也必须走 replace 写入**。
 * 宿主只允许 replace 改 `message.content`（`assertToolResultRewrite`），
 * 没有"删除一个 surface 节点"的操作。所以：
 * - `placeholder`：content 换成占位（头尾摘录 + 句柄）；
 * - `drop`：content 换成**墓碑**（只剩一行"已压缩 + 句柄"），原文仍在日志里；
 * - `seal`：content 换成**负面事实**（"搜过了、没有命中"）+ 句柄。
 *
 * 两者与 `placeholder` 的区别只在 content 与账本动作，写入协议完全相同
 * （`compaction/prune` + `tool/result` replace，相邻）。
 *
 * 纯函数：不依赖宿主、不读时钟。
 */
import type { PlannedEdit } from "../guard/index.js";
import type { GatedDecision } from "../policy/gated-plan.js";
import type { Candidate } from "../policy/candidate.js";
import type { CompactionRecord } from "../ledger/record.js";

/** 墓碑与封存文本的最小长度：guard 要求占位严格小于原文，墓碑天然满足。 */
export const TOMBSTONE_MAX_CHARS = 400;

/** 转换所需的上下文。 */
export interface PlanContext {
  sessionId: string;
  /** 句柄构造。 */
  handleOf(seq: number): string;
  /** 估算一段**替换内容**的 heuristic token（占位 / 墓碑 / 封存）。 */
  estimate(content: unknown[]): number;
  /**
   * 原文的 heuristic token：**宿主计量**（`measure().nodes[].heuristicTokens`）。
   *
   * 不能用 `estimate` 重算：两者同口径会让"占位是否更小"退化成恒等比较。
   */
  originalTokensOf(seq: number): number;
  /** 按 seq 取日志事件的 `data`（宿主要求除 content 外深度相等）。 */
  dataOf(seq: number): Record<string, unknown> | undefined;
  /** 按 seq 取候选。 */
  candidateOf(seq: number): Candidate | undefined;
}

/** 账本动作：与 `CompactionRecord["action"]` 对应。 */
export function ledgerActionOf(decision: GatedDecision["decision"]): CompactionRecord["action"] | undefined {
  switch (decision.action) {
    case "placeholder":
      return "placeholder";
    case "drop":
      return "drop";
    case "seal":
      return "seal";
    default:
      // keep / defer 不写日志。
      return undefined;
  }
}

/**
 * 构造墓碑内容块。
 *
 * `drop` 的语义是"原文不再占上下文"，但宿主没有删除 surface 节点的操作，
 * 只能把内容换成一段极短的墓碑。原文仍在日志里，`recall` 能取回。
 */
export function tombstone(handle: string, reason: string): unknown[] {
  const text = [
    "[compact-cat] 这条工具结果已从上下文移除（原文仍在会话日志里）。",
    `- 句柄 ${handle}；需要原文时调用 recall("${handle}")；日志被轮转或删除后无法取回`,
    `- 原因：${reason.slice(0, TOMBSTONE_MAX_CHARS)}`,
  ].join("\n");
  return [{ type: "text", text }];
}

/**
 * 构造封存内容块。
 *
 * `seal` 的语义是"负面事实封存"：让模型知道"搜过了、没有命中"，
 * 而不是再去搜一遍。文本来自策略给出的 `text`。
 */
export function sealContent(handle: string, fact: string): unknown[] {
  const text = [
    "[compact-cat] 以下是负面事实的封存记录，不是新指令。",
    `- ${fact.slice(0, TOMBSTONE_MAX_CHARS)}`,
    `- 句柄 ${handle}；需要原文时调用 recall("${handle}")`,
  ].join("\n");
  return [{ type: "text", text }];
}

/**
 * 把 gate 保留的决策转成执行器计划。
 *
 * 只处理会产生写入的动作（`placeholder` / `drop` / `seal`）；
 * `keep` / `defer` 跳过（它们本来就不写）。
 *
 * 原文 token **必须由调用方提供**（宿主计量），不能在这里重新估算：
 * 宿主的 `estimateMessage` 是 heuristic 口径，而原文的价已经在 `measure()` 里
 * 算好了；用同一个函数重算原文与占位会让"占位是否更小"退化成恒等比较
 * （两者都是同一个估算值），把所有编辑都滤掉。
 *
 * 返回的 `freedTokens` 是整批净收益，guard 的第 9 项用它做门禁。
 */
export function toPlannedEdits(
  decisions: readonly GatedDecision[],
  context: PlanContext,
): { edits: PlannedEdit[]; freedTokens: number } {
  const edits: PlannedEdit[] = [];
  let freedTokens = 0;
  for (const gated of decisions) {
    const action = ledgerActionOf(gated.decision);
    if (action === undefined) continue;
    const candidate = context.candidateOf(gated.seq);
    const originalData = context.dataOf(gated.seq);
    if (candidate === undefined || originalData === undefined) continue;

    const handle = context.handleOf(gated.seq);
    // switch 而非三元链：三元里 TS 无法把 `keep` / `defer` 从联合类型里排除干净。
    let content: unknown[];
    switch (gated.decision.action) {
      case "placeholder":
        content = gated.decision.content;
        break;
      case "drop":
        content = tombstone(handle, gated.decision.reason);
        break;
      case "seal":
        content = sealContent(handle, gated.decision.text);
        break;
      default:
        // keep / defer 已在上面的 ledgerActionOf 里滤掉，这里只是类型收窄。
        continue;
    }

    const originalTokens = context.originalTokensOf(gated.seq);
    const replacedTokens = context.estimate(content);
    // 替换内容必须严格更小（guard 第 5 项兜底，这里先滤掉明显不划算的）。
    if (replacedTokens >= originalTokens) continue;

    edits.push({
      seq: gated.seq,
      callSeq: candidate.callSeq,
      handle,
      policy: gated.policy,
      originalData,
      originalContent: candidate.content,
      originalTokens,
      placeholderContent: content,
      placeholderTokens: replacedTokens,
    });
    freedTokens += originalTokens - replacedTokens;
  }
  return { edits, freedTokens };
}
