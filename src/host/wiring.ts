/**
 * 宿主接线：把触发层挂到 `agent/created` / `agent/turn-stopping` / `agent/disposed`。
 *
 * 所有 `@deepseek-ai/*` 依赖都经 `adapter.ts` 收敛，这里只用 `any` 形状的宿主对象，
 * 不 import 任何宿主包。
 *
 * ⚠️ 三条硬纪律（M0 实测）：
 * 1. `agent/created` 是 **serial**：监听器抛错会让 **agent 起不来**。⇒ 全捕获。
 * 2. `agent/turn-stopping` 是 **serial 且无 containment**：抛错让整轮变 error；
 *    返回非 `null/false/undefined` 会让 serial 提前 bail。⇒ 全捕获 + 恒返回 undefined。
 * 3. `turn-stopping` 可能一轮多次（steer 场景）⇒ 幂等（候选判据天然排除已替换节点）。
 */
import { createLedger, resolveLedgerDir } from "../ledger/store.js";
import { createDiagnostics, type SessionDiagnostics } from "./diagnostics.js";
import { installRecall, restoreInMarkerTurn } from "./recall-wiring.js";
import { latestForTarget } from "../ledger/record.js";
import { parseHandle } from "../ledger/hash.js";
import { forgetSession, noteGuardFailure, noteGuardSuccess, runPass, type TriggerDeps } from "./trigger.js";
import { hostSessionOf, type AgentLike } from "./agent-face.js";
import type { PluginConfig } from "../config/types.js";

/** `urgentRatio` 不在 MVP 的 6 个配置键里：常量固定，避免多一个"整行插件消失"的失败模式。 */
const URGENT_RATIO = 0.9;

/** 每会话的接线状态。 */
interface AgentState {
  /** `recall` 工具的注销函数。 */
  recall?: () => void;
  /** 待执行的恢复：句柄 → resolve。marker turn 的 pre-step 里消费。 */
  pendingRestore?: { handle: string; resolve: (ok: boolean) => void };
}

/** 安装触发层的返回值。 */
export interface TriggerHandle {
  /** 清理函数（卸载插件 / 热重载时调用）。 */
  dispose(): void;
  /** per-session 诊断：面板与 `/api/compact-cat/session-diag` 读它。 */
  diagnostics: SessionDiagnostics;
  /**
   * 开启一个 marker 轮次：把恢复意图交给该会话的 `agent/pre-step`。
   *
   * 返回 `false` 表示排不进去（会话不活跃 / agent 不支持 followup）。
   * **只发意图**：真正的写入发生在 marker 轮次的 pre-step 里，返回值不代表写完。
   */
  startMarkerTurn(sessionId: string, marker: unknown): boolean;
}

/**
 * 安装触发层。
 *
 * 幂等：同一 ctx 重复调用先卸旧的（与 `routeDisposers` 同思路）。
 */
export function installTrigger(ctx: any, config: PluginConfig, trace: (message: string) => void): TriggerHandle {
  const diagnostics: SessionDiagnostics = createDiagnostics();
  const agents = new Map<object, AgentState>();
  const disposers: (() => void)[] = [];

  // waterfall 监听器带 `next` 第二个参数；签名放宽成可变参数。
  const off = (event: string, handler: (...args: any[]) => unknown): void => {
    try {
      const result = ctx.on(event, handler);
      if (typeof result === "function") disposers.push(result as () => void);
      else if (result && typeof (result as { dispose?: unknown }).dispose === "function") {
        disposers.push(() => (result as { dispose: () => void }).dispose());
      }
    } catch (error) {
      trace(`监听 ${event} 失败：${messageOf(error)}`);
    }
  };

  // ── agent/created：serial，抛错会让 agent 起不来 ⇒ 全捕获 ───────
  off("agent/created", (payload: { agent?: AgentLike }) => {
    try {
      const agent = payload?.agent;
      if (agent === undefined) return;
      const session = hostSessionOf(agent);
      if (session === undefined) return;
      const sessionId = sessionIdOf(session);
      const state: AgentState = {};
      agents.set(agent as unknown as object, state);
      // recall 常驻注册（S4：按需注册反而每次都制造 header churn）。
      void installRecall(
        { ctx, config, trace },
        sessionId,
        session,
        () => currentTurnOf(session),
      )
        .then((dispose) => {
          state.recall = dispose;
        })
        .catch((error: unknown) => {
          trace(`recall 注册失败：${messageOf(error)}`);
        });
      // 启动对账：崩溃后悬空的 prepared 记录按 replaceSeq 重扫日志。
      void reconcile(sessionId, session, config, diagnostics, trace).catch((error: unknown) => {
        trace(`会话 ${sessionId} 启动对账失败：${messageOf(error)}`);
      });
    } catch (error) {
      trace(`agent/created 处理失败：${messageOf(error)}`);
    }
  });

  // ── agent/turn-stopping：唯一写入点 ──────────────────────────
  // ⚠️ 必须 `await`：`turn-stopping` 之后紧接着就是 `turn/end`。
  // 用 `void runPass(...)` 时写入会漂到轮次关闭之后，`tool/result`(replace) 落在
  // turn 之外，宿主重载直接判会话损坏（SessionFormatError: tool/result is outside
  // an open turn）。实测损坏过一次会话日志，故这里同步等待，且用 await 而非
  // 返回 promise —— serial 监听器返回 promise 会改变 bail 语义。
  off("agent/turn-stopping", async (payload: { agent?: AgentLike; turn?: number }) => {
    try {
      const agent = payload?.agent;
      if (agent === undefined) return undefined;
      const session = hostSessionOf(agent);
      if (session === undefined) return undefined;
      const sessionId = sessionIdOf(session);
      const turn = typeof payload?.turn === "number" ? payload.turn : 0;
      const deps = buildDeps(ctx, session, sessionId, config, diagnostics, trace);
      // 全捕获：抛错会让整轮以 error 结束。
      const outcome = await runPass(deps, triggerConfig(config), turn);
      if (outcome.reason === "guard-rejected") noteGuardFailure(deps, turn);
      else if (outcome.edits > 0) noteGuardSuccess(sessionId);
    } catch (error) {
      // 写失败只能记诊断：此时 transcript 可能已有部分事件，不能回滚。
      trace(`agent/turn-stopping 处理失败：${messageOf(error)}`);
    }
    // serial：返回任何非 null/false/undefined 的值都会让后续监听器不再执行。
    return undefined;
  });

  // ── agent/pre-step：marker turn 里执行恢复 ────────────────────
  // 只在有 pendingRestore 时介入；否则原样透传（不调 next() 之外的任何东西）。
  off("agent/pre-step", async (payload: any, next: () => Promise<unknown>) => {
    try {
      const agent = payload?.agent;
      const state = agent === undefined ? undefined : agents.get(agent as unknown as object);
      const pending = state?.pendingRestore;
      if (pending === undefined) return await next();
      const session = hostSessionOf(agent);
      if (session === undefined) {
        pending.resolve(false);
        return { kind: "reject" };
      }
      const sessionId = sessionIdOf(session);
      const ledger = createLedger(resolveLedgerDir(config.ledgerDir));
      const records = await ledger.read(sessionId);
      const parsed = parseHandleSafe(pending.handle);
      const record =
        parsed === undefined ? undefined : latestForTarget(records, parsed.targetSeq);
      const result = await restoreInMarkerTurn({ ctx, config, trace }, sessionId, session, record);
      pending.resolve(result.landed);
      if (state !== undefined) state.pendingRestore = undefined;
      // reject：marker 消息不进 transcript，turn 以 blocked 结束（S2 实测）。
      return { kind: "reject" };
    } catch (error) {
      trace(`agent/pre-step 恢复处理失败：${messageOf(error)}`);
      // 抛错会让整轮失败 ⇒ 必须兜底成 reject。
      return { kind: "reject" };
    }
  });

  // ── agent/disposed：清理 per-agent 状态 ───────────────────────
  off("agent/disposed", (payload: { agent?: AgentLike }) => {
    try {
      const agent = payload?.agent;
      if (agent === undefined) return;
      const state = agents.get(agent as unknown as object);
      state?.recall?.();
      agents.delete(agent as unknown as object);
      const session = hostSessionOf(agent);
      if (session !== undefined) forgetSession(sessionIdOf(session));
    } catch {
      // 清理失败不影响主流程。
    }
  });

  return {
    diagnostics,
    startMarkerTurn(sessionId: string, marker: unknown): boolean {
      try {
        // 按 sessionId 找活跃 agent：`agents` 的 key 是 agent 对象，所以先反查。
        for (const [agent, state] of agents) {
          const session = hostSessionOf(agent as unknown as AgentLike);
          if (session === undefined || sessionIdOf(session) !== sessionId) continue;
          const target = agent as unknown as AgentLike;
          if (typeof target.followup !== "function") {
            trace(`会话 ${sessionId} 的 agent 不支持 followup，无法开启 marker 轮次`);
            return false;
          }
          // pre-step 只认 `state.pendingRestore`：先登记，再排队，顺序不能反。
          const handle = markerHandleOf(marker);
          if (handle === undefined) {
            trace("marker 消息里取不到句柄，拒绝开启 marker 轮次");
            return false;
          }
          state.pendingRestore = { handle, resolve: () => {} };
          try {
            target.followup(marker);
          } catch (error) {
            state.pendingRestore = undefined;
            trace(`开启 marker 轮次失败：${messageOf(error)}`);
            return false;
          }
          return true;
        }
        trace(`会话 ${sessionId} 没有活跃 agent，无法开启 marker 轮次`);
        return false;
      } catch (error) {
        trace(`startMarkerTurn 失败：${messageOf(error)}`);
        return false;
      }
    },
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose();
        } catch {
          // 卸载失败不阻止其它清理。
        }
      }
      for (const state of agents.values()) state.recall?.();
      agents.clear();
      diagnostics.clear();
    },
  };
}

/**
 * 从 marker 消息里取句柄。
 *
 * `markerMessage(handle)` 是宿主可读的文本；这里按它的固定前缀取回句柄，
 * 避免把"消息结构"再复制一份到 wiring 里。
 */
function markerHandleOf(marker: unknown): string | undefined {
  if (typeof marker === "string") return parseHandleSafe(marker) === undefined ? undefined : marker;
  if (typeof marker !== "object" || marker === null) return undefined;
  // `markerMessage()` 的形状是 `{ role, content: [{ type: "text", text }], id }`；
  // 句柄按固定前缀 `cc:` 出现在首块文本里。取回后再用 `parseHandleSafe` 验一遍，
  // 不合法就不开启轮次（宁可拒绝，也不要写一个指不到账本的句柄）。
  const content = (marker as { content?: unknown }).content;
  const blocks = Array.isArray(content) ? content : [];
  for (const block of blocks) {
    const text = (block as { text?: unknown })?.text;
    if (typeof text !== "string") continue;
    const match = /cc:[A-Za-z0-9_:-]+/.exec(text);
    if (match !== null && parseHandleSafe(match[0]) !== undefined) return match[0];
  }
  return undefined;
}

function triggerConfig(config: PluginConfig) {
  return {
    enabled: config.compactionEnabled,
    keepRecentTurns: config.keepRecentTurns,
    minTokens: config.minTokens,
    minGainTokens: config.minGainTokens,
    maxEditsPerPass: config.maxEditsPerPass,
    urgentRatio: URGENT_RATIO,
    // 跨候选策略（删除类）跟随总开关：没有独立配置键，避免多一个"整行插件消失"的失败模式。
    crossCandidate: config.compactionEnabled,
  };
}

/** 启动对账：悬空的 prepared 按 replaceSeq 重扫日志；日志不可查 ⇒ 停用该会话压缩。 */
async function reconcile(
  sessionId: string,
  session: any,
  config: PluginConfig,
  diagnostics: SessionDiagnostics,
  trace: (message: string) => void,
): Promise<void> {
  const ledger = createLedger(resolveLedgerDir(config.ledgerDir));
  const { settled, logUnreadable } = await ledger.reconcile(sessionId, async (replaceSeq) => {
    const event = session.eventAt?.(replaceSeq);
    return event !== undefined && event !== null;
  });
  if (settled.length > 0) {
    trace(`会话 ${sessionId} 启动对账补了 ${settled.length} 条记录：${settled.map((r) => `${r.targetSeq}=${r.state}`).join("、")}`);
  }
  if (logUnreadable) {
    // 日志不可查：不能"视为已应用"，必须停用该会话压缩。
    diagnostics.disable(sessionId, "session-unknown");
    diagnostics.skip(sessionId, 0, "session-unknown");
    trace(`会话 ${sessionId} 日志不可查，已停用压缩`);
  }
}

/** 把宿主对象适配成触发层需要的形状。 */
function buildDeps(
  ctx: any,
  session: any,
  sessionId: string,
  config: PluginConfig,
  diagnostics: SessionDiagnostics,
  trace: (message: string) => void,
): TriggerDeps {
  const ledger = createLedger(resolveLedgerDir(config.ledgerDir));
  let ledgerOk = true;
  return {
    sessionId,
    events: () => {
      const snapshot = session.snapshotEvents?.() ?? [];
      return snapshot as TriggerDeps extends { events(): infer E } ? E : never;
    },
    surface: () => [...(session.surface?.nodes ?? [])] as number[],
    protectedHead: () => {
      const nodes = session.surface?.nodes ?? [];
      const first = nodes[0];
      if (typeof first !== "number") return undefined;
      const event = session.eventAt?.(first);
      return event?.type === "system/message" ? first : undefined;
    },
    measure: () => {
      const meter = ctx.get?.("tokenMeter");
      if (meter === undefined || typeof meter.measure !== "function") {
        throw new Error("宿主 token 计量不可用");
      }
      return meter.measure(session);
    },
    estimateMessage: (message) => {
      const meter = ctx.get?.("tokenMeter");
      if (meter === undefined || typeof meter.estimateMessage !== "function") return 0;
      return meter.estimateMessage(message);
    },
    pressureRatio: () => {
      const meter = ctx.get?.("tokenMeter");
      const pressure = meter?.contextPressure?.(session);
      const tokens = pressure?.pressureTokens;
      const window = pressure?.contextWindow;
      if (typeof tokens !== "number" || typeof window !== "number" || window <= 0) return undefined;
      return tokens / window;
    },
    ledgerWritable: () => ledgerOk,
    executor: {
      sessionId,
      ledger,
      append: (inputs) => session.append(inputs),
      flush: async () => {
        const sessions = ctx.get?.("sessions");
        if (sessions === undefined || typeof sessions.flush !== "function") return false;
        // flush 的 rejection 必须吞掉：冒泡会让整轮变 error。
        return await sessions.flush(session);
      },
      generation: () => session.surface?.contentGeneration ?? 0,
    },
    diagnostics,
    trace,
  };
}

/** 当前轮次：宿主 agent 的 phase.turn；取不到时退回日志推算。 */
function currentTurnOf(session: any): number {
  const events = session.snapshotEvents?.() ?? [];
  let turn = 1;
  for (const event of events as { type?: string; data?: { turn?: unknown } }[]) {
    if (event.type !== "turn/start") continue;
    const value = event.data?.turn;
    if (typeof value === "number" && Number.isInteger(value) && value >= turn) turn = value;
  }
  return turn;
}

function parseHandleSafe(handle: string): { sessionId: string; targetSeq: number } | undefined {
  try {
    return parseHandle(handle);
  } catch {
    return undefined;
  }
}

function sessionIdOf(session: any): string {
  const id = session?.id ?? session?.header?.id;
  return typeof id === "string" ? id : "unknown-session";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
