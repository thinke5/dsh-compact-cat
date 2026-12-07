/**
 * `recall` 工具与恢复的宿主接线。
 *
 * 所有 `@deepseek-ai/*` 依赖都经 `adapter.ts` 收敛。
 *
 * 注册时机（S4 静态确证）：**常驻注册**，在 `agent/created` 注册、`agent/disposed` 注销。
 * `tools/change` 只是 emit、agent-loop 不监听它；header churn 来自下一次构建请求时
 * 比较装配结果与已记录 header ⇒ 按需注册反而每次都制造 churn。
 */
import { toolsOf, type ToolDefinitionLike } from "./adapter.js";
import { createLedger, resolveLedgerDir, type Ledger } from "../ledger/store.js";
import { latestForTarget, type CompactionRecord } from "../ledger/record.js";
import {
  RECALL_DESCRIPTION,
  RECALL_OUTPUT_SCHEMA,
  RECALL_PARAMETERS,
  executeRecall,
  type RecallDeps,
} from "../recall/tool.js";
import { QUOTA_DEFAULTS, freshUsage, type QuotaUsage } from "../recall/quota.js";
import { executeRestore, markerMessage, type RestoreDeps } from "../recall/restore.js";
import type { RecordLookup, EventReader } from "../ledger/recall.js";
import type { PluginConfig } from "../config/types.js";

/** 每会话的 recall 状态：账本索引 + 额度。 */
interface RecallState {
  records: CompactionRecord[];
  usage: Map<number, QuotaUsage>;
  disposer?: () => void;
}

/** 接线所需的宿主能力。 */
export interface RecallHost {
  ctx: any;
  config: PluginConfig;
  trace(message: string): void;
}

/**
 * 为一个 agent 装上 `recall` 工具。
 *
 * 返回清理函数；`agent/disposed` 时调用。
 */
export async function installRecall(
  host: RecallHost,
  sessionId: string,
  session: any,
  turnOf: () => number,
): Promise<() => void> {
  const tools = toolsOf(host.ctx);
  if (tools === undefined) {
    host.trace("ctx.tools 不可用，recall 未注册");
    return () => {};
  }
  const ledger: Ledger = createLedger(resolveLedgerDir(host.config.ledgerDir));
  const state: RecallState = { records: await ledger.read(sessionId), usage: new Map() };

  const lookup: RecordLookup = {
    byHandle: (handle) => state.records.find((r) => r.handle === handle),
    byTargetSeq: (targetSeq) => latestForTarget(state.records, targetSeq),
  };
  const readEvent: EventReader = (seq) => session.eventAt?.(seq);

  const deps: RecallDeps = {
    lookup,
    readEvent,
    estimateText: (text) => {
      const meter = host.ctx.get?.("tokenMeter");
      if (meter === undefined || typeof meter.estimateMessage !== "function") {
        return Math.ceil(text.length / 4);
      }
      return meter.estimateMessage({ role: "tool", content: [{ type: "text", text }] });
    },
    contextWindow: () => {
      const meter = host.ctx.get?.("tokenMeter");
      const pressure = meter?.contextPressure?.(session);
      return typeof pressure?.contextWindow === "number" ? pressure.contextWindow : undefined;
    },
    // 额度计数持久化到账本目录旁的额度文件；丢失 ⇒ fail-closed。
    loadUsage: async (turn) => state.usage.get(turn) ?? freshUsage(),
    saveUsage: async (turn, usage) => {
      state.usage.set(turn, usage);
    },
    trace: (message) => host.trace(message),
    quota: QUOTA_DEFAULTS,
  };

  // 直接构造普通对象（不 import dsh-tools，见 adapter.ts 的说明）。
  const definition: ToolDefinitionLike = {
    name: "recall",
    description: RECALL_DESCRIPTION,
    parameters: RECALL_PARAMETERS,
    output: {
      schema: RECALL_OUTPUT_SCHEMA,
      render: (_args: unknown, value: never) => {
        const typed = value as { text: string; state: string; note: string };
        return typed.state === "ok"
          ? [{ type: "text", text: typed.text }]
          : [{ type: "text", text: `recall ${typed.state}：${typed.note}` }];
      },
    },
    // 降 provider 侧声明前缀重写成本；**不能**避免 header 事件（S4）。
    deferLoading: true,
    timeoutMs: 10_000,
    execute: async (args: never) => executeRecall(args as { handle: string }, deps, turnOf()),
  };

  const disposer = tools.register(definition) as (() => void) | undefined;
  state.disposer = disposer;
  host.trace(`recall 已注册（会话 ${sessionId}）`);
  return () => {
    try {
      disposer?.();
    } catch {
      // 注销失败不阻止其它清理。
    }
  };
}

/** 恢复所需的宿主能力（marker turn 内调用）。 */
export function restoreDepsOf(
  host: RecallHost,
  sessionId: string,
  session: any,
): RestoreDeps {
  return {
    sessionId,
    events: () => session.snapshotEvents?.() ?? [],
    surface: () => [...(session.surface?.nodes ?? [])],
    eventAt: (seq) => session.eventAt?.(seq),
    append: (inputs) => session.append(inputs),
    flush: async () => {
      const sessions = host.ctx.get?.("sessions");
      if (sessions === undefined || typeof sessions.flush !== "function") return false;
      return await sessions.flush(session);
    },
    trace: (message) => host.trace(message),
  };
}

/**
 * 在 marker turn 的 `pre-step` 里执行恢复。
 *
 * 调用方负责：① `agent.followup(markerMessage(handle))` 开启 marker turn；
 * ② 在该轮的 `agent/pre-step` 里调用本函数；③ 返回 `{ kind: 'reject' }`。
 *
 * 异常一律吞掉：pre-step 抛错会让整轮以 error 结束。
 */
export async function restoreInMarkerTurn(
  host: RecallHost,
  sessionId: string,
  session: any,
  record: CompactionRecord | undefined,
): Promise<{ landed: boolean; reason?: string }> {
  try {
    const result = await executeRestore(record, restoreDepsOf(host, sessionId, session));
    return { landed: result.landed, ...(result.reason === undefined ? {} : { reason: result.reason }) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    host.trace(`恢复执行抛错（已捕获）：${reason}`);
    return { landed: false, reason };
  }
}

export { markerMessage };
