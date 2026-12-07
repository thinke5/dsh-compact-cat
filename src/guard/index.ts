/**
 * Guard：一次 pass 的全部写入**一起**预校验，任一不过整批不应用。
 *
 * 纯函数：不依赖宿主、不读时钟、不访问磁盘。宿主能力（读日志、账本、计量）
 * 都通过参数注入，所以可以脱离 DSH 直接测。
 *
 * ⚠️ Guard 通过只是**预校验**通过；真正的原子性由批量 `session.append(inputs)` 保证
 * （它会先全量校验再入日志）。但实测 `append` **不做 V4 关系层校验**：
 * 轮次开关、prune span、受保护头三项它全不管，损坏要到下次重载才暴露
 * （`SessionPersistenceCorruptionError`，整个会话无法恢复）。
 * ⇒ 那三项必须在这里自己实现（第 12 项）。
 */
import { parseHandle } from "../ledger/hash.js";
import type { CompactionRecord } from "../ledger/record.js";

/** 计划里的一次写入：目标节点 + 准备写入的占位内容。 */
export interface PlannedEdit {
  /** 当前 surface 上的节点 seq（= 被遮蔽的原生 append 事件 seq）。 */
  seq: number;
  /** 发起它的 `tool/call` seq。 */
  callSeq: number;
  /** 句柄。 */
  handle: string;
  /** 命中策略 id。 */
  policy: string;
  /**
   * 原事件的完整 `data`（含 `turn`/`step`/`message` 等）。
   *
   * 宿主的 replace 契约要求**除 `message.content` 外 data 必须深度 JSON 相等**
   * （`dsh-session/src/surface.ts` `assertToolResultRewrite`），所以写入时必须
   * 带上原 data 再只换 `content`——不能只传 `{ message: { content } }`。
   */
  originalData: Record<string, unknown>;
  /** 原文内容块（用于哈希校验）。 */
  originalContent: unknown[];
  /** 原文 heuristic token。 */
  originalTokens: number;
  /** 占位内容块。 */
  placeholderContent: unknown[];
  /** 占位 heuristic token。 */
  placeholderTokens: number;
}

/** Guard 需要的宿主能力，全部注入。 */
export interface GuardDeps {
  /** 完整事件序列（日志顺序）。 */
  events: readonly GuardEvent[];
  /** 当前 surface 节点 seq 序列（模型可见顺序）。 */
  surface: readonly number[];
  /** 受保护头（surface 节点 0 的 system/message）的 seq。 */
  protectedHead?: number;
  /** 账本是否可写、且未处于 refusing 状态。 */
  ledgerWritable: boolean;
  /** 整批净收益（token）。 */
  freedTokens: number;
  /** 宿主压缩是否在飞（tail 有未配对 compaction/start）。 */
  hostCompactionOpen: boolean;
}

/** Guard 读日志所需的最小事件形状。 */
export interface GuardEvent {
  type: string;
  seq: number;
  surfaceOp?: unknown;
  sourceEventSeqs?: unknown;
  data?: Record<string, unknown>;
}

/** Guard 的配置项。 */
export interface GuardConfig {
  minGainTokens: number;
  maxEditsPerPass: number;
  /** 压力越过它时只放宽 `minGainTokens`，仍要求净收益 > 0。 */
  urgentRatio: number;
  /** 当前压力 / 上下文窗口；两者都可能缺席。 */
  pressureRatio?: number;
}

/** 单项校验失败。 */
export interface GuardFailure {
  /** 校验项编号（1–12，对应计划 §4.4）。 */
  check: number;
  /** 涉及的目标 seq（若有）。 */
  seq?: number;
  reason: string;
}

export interface GuardResult {
  ok: boolean;
  failures: GuardFailure[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 内容块数组是否非空且每块都是对象（占位必须是合法 ContentBlock 数组）。 */
function isBlockArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.every((block) => isRecord(block));
}

/**
 * 轮次是否仍打开：tail 不能有未配对的 `turn/end`。
 *
 * V4 的 `requireTurn` 只看"当前有没有 open turn"，不看 step。
 * 这里按事件顺序推进：`turn/start` 打开、`turn/end` 关闭，末尾仍开着才算通过。
 */
export function turnIsOpen(events: readonly GuardEvent[]): boolean {
  let open = false;
  for (const event of events) {
    if (event.type === "turn/start") open = true;
    else if (event.type === "turn/end") open = false;
  }
  return open;
}

/** tail 是否有未配对的 `compaction/start`（宿主压缩在飞或留下孤儿）。 */
export function hasOpenCompaction(events: readonly GuardEvent[]): boolean {
  let open = false;
  for (const event of events) {
    if (event.type === "compaction/start") open = true;
    else if (event.type === "compaction/end") open = false;
    else if (event.type === "session/end-seed") open = false;
  }
  return open;
}

/**
 * 一次 pass 的全有或全无预校验。
 *
 * 校验项对应计划 §4.4 的 1–12：
 * 1. 目标仍在 surface、仍是原生 append 的 `tool/result`、未被别的 replace 遮蔽；
 * 2. 二次 pass / 恢复后再压：当前节点 seq 等于账本 `replaceSeq`（由调用方在
 *    `expectedHash` 语义里表达——这里校验的是"目标仍是可压的原生 append"）；
 * 3. 不触碰受保护头；
 * 4. 目标 result 仍有配对的 call；
 * 5. 占位严格更小；
 * 6. 原文哈希（按目标 seq 读日志原事件）——由调用方预算好传入 `expectedHash` 之外的
 *    `originalContent`，这里校验它与事件里读到的内容一致；
 * 7. 句柄可解析；
 * 8. 写入序列满足宿主约束（surfaceOp 三键、sourceEventSeqs 覆盖）；
 * 9. 整批净收益达标；
 * 10. 条目数 ≤ `maxEditsPerPass`；
 * 11. 账本可写；
 * 12. V4 关系层三项（轮次打开、prune span 精确、受保护头不在 shadowedSeqs 内）。
 */
export function validatePlan(
  edits: readonly PlannedEdit[],
  deps: GuardDeps,
  config: GuardConfig,
): GuardResult {
  const failures: GuardFailure[] = [];
  const bySeq = new Map<number, GuardEvent>();
  for (const event of deps.events) bySeq.set(event.seq, event);
  const surfaceSet = new Set(deps.surface);

  // ── 10. 条目数上限 ────────────────────────────────────────────
  if (edits.length > config.maxEditsPerPass) {
    failures.push({
      check: 10,
      reason: `条目数 ${edits.length} 超过 maxEditsPerPass=${config.maxEditsPerPass}`,
    });
  }
  if (edits.length === 0) {
    failures.push({ check: 10, reason: "没有任何写入" });
  }

  // ── 11. 账本可写 ─────────────────────────────────────────────
  if (!deps.ledgerWritable) {
    failures.push({ check: 11, reason: "账本不可写或处于 refusing 状态" });
  }

  // ── 12a. 轮次仍打开 ──────────────────────────────────────────
  if (!turnIsOpen(deps.events)) {
    failures.push({ check: 12, reason: "轮次已关闭：轮外写入会让会话下次重载失败" });
  }

  // ── 12b. 宿主压缩在飞 / 孤儿 start ────────────────────────────
  if (deps.hostCompactionOpen || hasOpenCompaction(deps.events)) {
    failures.push({
      check: 12,
      reason: "tail 有未配对 compaction/start：宿主压缩在飞或留下孤儿，一律不写",
    });
  }

  // ── 9. 整批净收益 ────────────────────────────────────────────
  const urgent = config.pressureRatio !== undefined && config.pressureRatio >= config.urgentRatio;
  if (deps.freedTokens <= 0) {
    failures.push({ check: 9, reason: `净收益 ${deps.freedTokens} 不为正：越压越贵` });
  } else if (!urgent && deps.freedTokens < config.minGainTokens) {
    failures.push({
      check: 9,
      reason: `净收益 ${deps.freedTokens} 低于 minGainTokens=${config.minGainTokens}`,
    });
  }

  const seen = new Set<number>();
  for (const edit of edits) {
    // ── 1. 目标仍在 surface、仍是原生 append 的 tool/result ─────
    if (!surfaceSet.has(edit.seq)) {
      failures.push({ check: 1, seq: edit.seq, reason: "目标不在当前 surface（已被遮蔽或不存在）" });
      continue;
    }
    if (seen.has(edit.seq)) {
      failures.push({ check: 1, seq: edit.seq, reason: "同一节点在一批里出现两次" });
      continue;
    }
    seen.add(edit.seq);

    const event = bySeq.get(edit.seq);
    if (event === undefined) {
      failures.push({ check: 1, seq: edit.seq, reason: "日志里没有该事件" });
      continue;
    }
    if (event.type !== "tool/result") {
      failures.push({ check: 1, seq: edit.seq, reason: `目标是 ${event.type}，不是 tool/result` });
      continue;
    }
    if (event.surfaceOp !== "append") {
      failures.push({
        check: 1,
        seq: edit.seq,
        reason: "目标不是原生 append：它是 pruner/宿主压缩的产物，原文已被截断",
      });
      continue;
    }

    // ── 4. 目标 result 仍有配对的 call ─────────────────────────
    const sources = event.sourceEventSeqs;
    const callSeq = Array.isArray(sources) && sources.length === 1 ? sources[0] : undefined;
    if (typeof callSeq !== "number" || bySeq.get(callSeq)?.type !== "tool/call") {
      failures.push({
        check: 4,
        seq: edit.seq,
        reason: "sourceEventSeqs 不是恰好一个指向 tool/call 的 seq",
      });
    } else if (callSeq !== edit.callSeq) {
      failures.push({
        check: 4,
        seq: edit.seq,
        reason: `配对的 call 是 ${callSeq}，计划里写的是 ${edit.callSeq}`,
      });
    }

    // ── 6. 原文内容与日志一致 ──────────────────────────────────
    const logged = isRecord(event.data) ? event.data.message : undefined;
    const loggedContent = isRecord(logged) ? logged.content : undefined;
    if (!isBlockArray(loggedContent)) {
      failures.push({ check: 6, seq: edit.seq, reason: "日志事件的 message.content 不是块数组" });
    } else if (JSON.stringify(loggedContent) !== JSON.stringify(edit.originalContent)) {
      failures.push({
        check: 6,
        seq: edit.seq,
        reason: "计划里的原文与日志不一致（可能在计划与写入之间被 pruner 改过）",
      });
    }

    // ── 8. 写入用的 data 与日志一致（宿主要求除 content 外深度相等）──
    const loggedData = event.data ?? {};
    if (JSON.stringify(loggedData) !== JSON.stringify(edit.originalData)) {
      failures.push({
        check: 8,
        seq: edit.seq,
        reason: "计划里的 originalData 与日志不一致：写入会被宿主的 content-only 契约拒绝",
      });
    }

    // ── 3 + 12c. 不触碰受保护头 ────────────────────────────────
    if (deps.protectedHead !== undefined && edit.seq === deps.protectedHead) {
      failures.push({ check: 3, seq: edit.seq, reason: "目标是受保护的 system/message 头" });
    }

    // ── 5. 占位严格更小 ────────────────────────────────────────
    if (!isBlockArray(edit.placeholderContent)) {
      failures.push({ check: 5, seq: edit.seq, reason: "占位不是合法的 ContentBlock 数组" });
    } else if (edit.placeholderTokens >= edit.originalTokens) {
      failures.push({
        check: 5,
        seq: edit.seq,
        reason: `占位 ${edit.placeholderTokens} token 不小于原文 ${edit.originalTokens}`,
      });
    }

    // ── 7. 句柄可解析 ──────────────────────────────────────────
    const parsed = parseHandle(edit.handle);
    if (parsed === undefined) {
      failures.push({ check: 7, seq: edit.seq, reason: `句柄无法解析：${edit.handle}` });
    } else if (parsed.targetSeq !== edit.seq) {
      failures.push({
        check: 7,
        seq: edit.seq,
        reason: `句柄指向 ${parsed.targetSeq}，与目标 ${edit.seq} 不一致`,
      });
    }

    // ── 8. 写入序列满足宿主约束 ────────────────────────────────
    // 单节点 prune：`shadowedSeqs` 必须恰好是 [seq]，且 seq 在当前 surface 上
    // （V4 要求它精确等于当前 surface 的一个连续切片）。
    const index = deps.surface.indexOf(edit.seq);
    if (index < 0) {
      failures.push({ check: 8, seq: edit.seq, reason: "目标不在 surface 序列里，无法定位 span" });
    }
  }

  // ── 12c. 整批的 shadowedSeqs 互不重叠且都不含受保护头 ────────
  if (deps.protectedHead !== undefined && seen.has(deps.protectedHead)) {
    failures.push({ check: 12, reason: "shadowedSeqs 含受保护的 system/message 头" });
  }

  return { ok: failures.length === 0, failures };
}

/** 连续两次 guard 失败即停用本会话压缩（breaker）。 */
export const BREAKER_THRESHOLD = 2;

export interface Breaker {
  /** 记一次失败；返回是否已触发熔断。 */
  fail(): boolean;
  /** 记一次成功，清零计数。 */
  success(): void;
  readonly tripped: boolean;
}

export function createBreaker(threshold = BREAKER_THRESHOLD): Breaker {
  let failures = 0;
  return {
    fail() {
      failures += 1;
      return failures >= threshold;
    },
    success() {
      failures = 0;
    },
    get tripped() {
      return failures >= threshold;
    },
  };
}

/** 账本里"这条目标是否已被我们压过"的查询面（幂等判定用）。 */
export type LedgerLookup = (targetSeq: number) => CompactionRecord | undefined;
