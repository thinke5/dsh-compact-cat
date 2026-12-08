/**
 * per-session 诊断：每个会话一条独立的跳过/执行记录。
 *
 * 为什么不用进程级环形日志：一期 `DIAG` 是**进程级 40 条环形缓冲**，
 * 多会话下会互相挤掉——"为什么这条没被压"在有并发会话时根本查不到。
 *
 * M3 的验收前置是"跳过原因在诊断通道与面板上都可见"：首次开启压缩时如果
 * 看不到跳过原因，用户只会觉得"开了没反应"。
 *
 * 纯内存、无宿主依赖：诊断是只读面板的数据源，不写磁盘（磁盘那一份是
 * `entry.ts` 的 `diag.log`，两条通道互补：这里给面板，那里给事后排查）。
 */

/** 一次 pass 为什么没写。 */
export type SkipReason =
  | "disabled"
  | "below-min-tokens"
  | "no-candidates"
  | "below-min-gain"
  | "guard-rejected"
  | "host-compaction-open"
  | "turn-closed"
  | "ledger-refusing"
  | "breaker-tripped"
  | "session-unknown"
  | "gate-cancelled"
  | "error";

/** 跳过原因的中文说明（面板与诊断共用）。 */
export const SKIP_LABELS: Readonly<Record<SkipReason, string>> = Object.freeze({
  disabled: "总开关未开启（compaction.enabled=false）",
  "below-min-tokens": "请求压力低于 minTokens，不启动",
  "no-candidates": "保留窗口之外没有可压的工具结果",
  "below-min-gain": "净收益低于 minGainTokens，不写（避免越压越贵）",
  "guard-rejected": "预校验未通过，整批不应用",
  "host-compaction-open": "宿主压缩在飞或留下孤儿 compaction/start",
  "turn-closed": "轮次已关闭：轮外写入会损坏会话重载",
  "ledger-refusing": "账本不可写，拒绝压缩（transcript 未被触碰）",
  "breaker-tripped": "连续两次预校验失败，已停用本会话压缩",
  "session-unknown": "启动对账发现日志不可查，已停用本会话压缩",
  "gate-cancelled": "survivor gate 取消：会失去最后一份活副本（不写）",
  error: "执行时抛错（已捕获，未冒泡）",
});

/** 一条诊断记录。 */
export interface DiagEntry {
  at: string;
  turn: number;
  kind: "skip" | "pass" | "error";
  reason?: SkipReason;
  message: string;
  /** 这次 pass 写入了多少条、净收益多少。 */
  edits?: number;
  freedTokens?: number;
}

/** 单个会话保留多少条诊断。 */
const MAX_ENTRIES = 40;
/** 最多同时跟踪多少个会话（防内存泄漏）。 */
const MAX_SESSIONS = 32;

export interface SessionDiagnostics {
  /** 记一条跳过。 */
  skip(sessionId: string, turn: number, reason: SkipReason, detail?: string): void;
  /** 记一次成功 pass。 */
  pass(sessionId: string, turn: number, edits: number, freedTokens: number): void;
  /** 记一条错误（已捕获）。 */
  error(sessionId: string, turn: number, message: string): void;
  /** 读某会话的诊断（面板用）；没有记录返回空数组。 */
  read(sessionId: string): DiagEntry[];
  /** 该会话是否已被熔断 / 停用。 */
  disabled(sessionId: string): boolean;
  /** 停用某会话的压缩（熔断或对账 unknown）。 */
  disable(sessionId: string, reason: SkipReason): void;
  /** 清理某会话的诊断（会话销毁时）。 */
  forget(sessionId: string): void;
  /** 清空全部（测试用）。 */
  clear(): void;
}

export function createDiagnostics(): SessionDiagnostics {
  const entries = new Map<string, DiagEntry[]>();
  const disabled = new Map<string, SkipReason>();

  const push = (sessionId: string, entry: DiagEntry): void => {
    const list = entries.get(sessionId) ?? [];
    list.push(entry);
    // 单会话环形：超出后丢最旧的。
    if (list.length > MAX_ENTRIES) list.shift();
    entries.set(sessionId, list);
    // 会话数上限：超出后淘汰最久未写入的（Map 保持插入序）。
    if (entries.size > MAX_SESSIONS) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined && oldest !== sessionId) {
        entries.delete(oldest);
        disabled.delete(oldest);
      }
    }
  };

  return {
    skip(sessionId, turn, reason, detail) {
      const label = SKIP_LABELS[reason];
      push(sessionId, {
        at: new Date().toISOString(),
        turn,
        kind: "skip",
        reason,
        message: detail === undefined ? label : `${label}：${detail}`,
      });
    },
    pass(sessionId, turn, edits, freedTokens) {
      push(sessionId, {
        at: new Date().toISOString(),
        turn,
        kind: "pass",
        message: `压缩 ${edits} 条，净省 ${freedTokens} token`,
        edits,
        freedTokens,
      });
    },
    error(sessionId, turn, message) {
      push(sessionId, {
        at: new Date().toISOString(),
        turn,
        kind: "error",
        reason: "error",
        message: `${SKIP_LABELS.error}：${message}`,
      });
    },
    read(sessionId) {
      return [...(entries.get(sessionId) ?? [])];
    },
    disabled(sessionId) {
      return disabled.has(sessionId);
    },
    disable(sessionId, reason) {
      disabled.set(sessionId, reason);
    },
    forget(sessionId) {
      entries.delete(sessionId);
      disabled.delete(sessionId);
    },
    clear() {
      entries.clear();
      disabled.clear();
    },
  };
}
