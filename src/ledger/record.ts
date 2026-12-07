/**
 * 账本记录与状态机。
 *
 * 纯类型 + 纯函数：不依赖宿主、不读时钟、不访问磁盘。落盘与对账在 `store.ts`。
 *
 * 状态机只有四个态，且转移规则写死在这里——v1 稿只有三个态、没有转移规则、
 * 也没有启动扫描，导致"prepared 无收据"永远悬空。
 */

/** 账本动作：策略判定出的动作，加上恢复与"被宿主覆盖"。 */
export type LedgerAction = "placeholder" | "drop" | "seal" | "restore" | "superseded";

/**
 * 账本状态。
 *
 * - `prepared`：批量 append 之前写下，表示"打算写"。
 * - `applied`：`flush` 返回 `true` 之后（`false` 不能当已应用——它表示没有持久化监听器）。
 * - `abandoned`：append 抛错（未入日志），或启动对账发现日志里没有该 replace。
 * - `unknown`：启动对账时日志不可查。**必须停用该会话压缩**，不能"视为已应用"。
 */
export type LedgerState = "prepared" | "applied" | "abandoned" | "unknown";

/** 一条压缩记录。 */
export interface CompactionRecord {
  /** 记录键：`sha256(sessionId ‖ targetSeq ‖ replaceSeq ‖ generation ‖ policyId@version ‖ originalHash)`。 */
  id: string;
  /** 句柄：`cc:<完整 sessionId>:<targetSeq>`。 */
  handle: string;
  sessionId: string;
  /** 被遮蔽的原始事件 seq。 */
  targetSeq: number;
  /** 写入的 replace 事件 seq；对账时按它重扫日志。 */
  replaceSeq?: number;
  policy: { id: string; version: number };
  action: LedgerAction;
  originalHash: string;
  /** canonical JSON 规范化版本；升级时按版本解析。 */
  hashVersion: number;
  originalTokens: number;
  replacedTokens: number;
  turn: number;
  generation: number;
  state: LedgerState;
  /** ISO 时间戳，仅用于展示与排序，不参与任何判定。 */
  at: string;
}

/**
 * 合法转移。
 *
 * `prepared` 是唯一的入口态；其余三态都是终态（append-only 账本里不再改写，
 * 修正靠追加新记录）。这条规则让"崩溃后重扫"有确定答案：
 * 看到 `prepared` 就是"没写完"，看到其余三态就是"已有结论"。
 */
const TRANSITIONS: ReadonlyMap<LedgerState, readonly LedgerState[]> = new Map([
  ["prepared", ["applied", "abandoned", "unknown"]],
  ["applied", []],
  ["abandoned", []],
  ["unknown", []],
]);

export function canTransition(from: LedgerState, to: LedgerState): boolean {
  return TRANSITIONS.get(from)?.includes(to) ?? false;
}

/** 终态：不需要再对账。 */
export function isTerminal(state: LedgerState): boolean {
  return state !== "prepared";
}

/**
 * 记录键的输入字段（按固定顺序拼接）。
 *
 * 必须含 `targetSeq` / `replaceSeq` / `generation`：v1 稿的键里没有它们，
 * "恢复后再压"会命中旧记录，把新压缩当成幂等命中跳过。
 * `replaceSeq` 允许缺省（`prepared` 时还没分配），用 `-1` 占位保持键稳定。
 */
export interface RecordKeyInput {
  sessionId: string;
  targetSeq: number;
  replaceSeq?: number;
  generation: number;
  policyId: string;
  policyVersion: number;
  originalHash: string;
}

/** 记录键的规范化文本：字段间用 `‖`（U+2016）分隔，字段内不允许出现它。 */
export function recordKeyText(input: RecordKeyInput): string {
  const fields = [
    input.sessionId,
    String(input.targetSeq),
    String(input.replaceSeq ?? -1),
    String(input.generation),
    `${input.policyId}@${input.policyVersion}`,
    input.originalHash,
  ];
  return fields.join("‖");
}

/**
 * 计算记录键。
 *
 * 与 `hashContent` 一样走 `crypto.subtle`，保持纯函数语义（同样的输入永远同样的输出）。
 */
export async function recordKey(input: RecordKeyInput): Promise<string> {
  const bytes = new TextEncoder().encode(recordKeyText(input));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * 按 `targetSeq` 取"当前有效"的记录。
 *
 * 同一 `targetSeq` 可能有多条（压缩 → 恢复 → 再压缩）。当前有效的是**最后一条**
 * 终态或 `prepared` 记录；被恢复的记录不再是"当前占位"的来源。
 */
export function latestForTarget(
  records: readonly CompactionRecord[],
  targetSeq: number,
): CompactionRecord | undefined {
  let latest: CompactionRecord | undefined;
  for (const record of records) {
    if (record.targetSeq !== targetSeq) continue;
    if (latest === undefined || record.at >= latest.at) latest = record;
  }
  return latest;
}

/**
 * 找出需要启动对账的记录：`prepared` 且没有后续终态。
 *
 * 账本是 append-only 的，所以"有后续"就是"存在同 id 的终态记录"。
 */
export function pendingRecords(records: readonly CompactionRecord[]): CompactionRecord[] {
  const settled = new Set<string>();
  for (const record of records) {
    if (isTerminal(record.state)) settled.add(record.id);
  }
  const seen = new Set<string>();
  const pending: CompactionRecord[] = [];
  for (const record of records) {
    if (record.state !== "prepared") continue;
    if (settled.has(record.id) || seen.has(record.id)) continue;
    seen.add(record.id);
    pending.push(record);
  }
  return pending;
}
