/**
 * host 端取数：把会话事件整理成上下文树，并提供按 seq 取原文。
 * 只读；不注册任何路由（路由在 routes.ts），不在读取路径上做任何写入。
 */
import { tokenMeterOf, type Session, type SessionEvent } from "../host/adapter.js";
import { buildDetail } from "../trajectory/detail.js";
import { projectTrajectory } from "../trajectory/project.js";
import type { RawEvent } from "../trajectory/events.js";
import type { DetailView, TrajectorySnapshot } from "../trajectory/types.js";

export interface SourceOptions {
  /** 首屏加载最近多少轮，默认取插件配置 recentTurns。 */
  recentTurns: number;
}

/** 宿主会话的最小读面：只关心事件快照，取数不依赖宿主的其它方法。 */
export interface SessionLike {
  snapshotEvents(): readonly unknown[];
}

/** 宿主上下文上读取会话与计量的最小面。 */
export interface HostCtx {
  sessions?: { get?(id: string): SessionLike | undefined };
  tokenMeter?: unknown;
}

/** 取值对象统一拍平成普通数据，投影函数只认普通 JSON 形状。 */
function toRawEvents(session: SessionLike): RawEvent[] {
  return session.snapshotEvents().map((event) => {
    const record = event as unknown as SessionEvent & {
      surfaceOp?: unknown;
      sourceEventSeqs?: number[];
    };
    return {
      type: String(record.type),
      seq: Number(record.seq),
      time: (record as { time?: number }).time,
      data: (record as { data?: Record<string, unknown> }).data,
      surfaceOp: record.surfaceOp,
      sourceEventSeqs: record.sourceEventSeqs,
    } as RawEvent;
  });
}

function meterMap(ctx: HostCtx, session: Session): Map<number, number> | undefined {
  const meter = tokenMeterOf(ctx);
  if (meter === undefined) return undefined;
  try {
    const measured = meter.measure(session);
    return new Map(measured.nodes.map((node) => [node.seq, node.tokens]));
  } catch {
    return undefined;
  }
}

export interface Store {
  /** 会话是否仍可读；false 时路由返回 404。 */
  has(sessionId: string): boolean;
  snapshot(sessionId: string, recentTurns?: number): TrajectorySnapshot | undefined;
  detail(sessionId: string, seq: number, subCallId?: string): DetailView | undefined;
}

export function createStore(ctx: HostCtx, options: SourceOptions): Store {
  const sessionOf = (sessionId: string): SessionLike | undefined => {
    const store = ctx.sessions;
    if (!store || typeof store.get !== "function") return undefined;
    try {
      return store.get(sessionId);
    } catch {
      return undefined;
    }
  };
  const eventsOf = (sessionId: string): RawEvent[] | undefined => {
    const session = sessionOf(sessionId);
    if (session === undefined) return undefined;
    try {
      return toRawEvents(session);
    } catch {
      return undefined;
    }
  };
  return {
    has: (sessionId) => sessionOf(sessionId) !== undefined,
    snapshot(sessionId, recentTurns) {
      const session = sessionOf(sessionId);
      const events = eventsOf(sessionId);
      if (session === undefined || events === undefined) return undefined;
      const snapshot = projectTrajectory(events, {
        recentTurns: recentTurns ?? options.recentTurns,
        meter: meterMap(ctx, session as unknown as Session),
      });
      return { ...snapshot, session: { ...snapshot.session, id: sessionId } };
    },
    detail(sessionId, seq, subCallId) {
      const events = eventsOf(sessionId);
      if (events === undefined) return undefined;
      return buildDetail(events, seq, { subCallId });
    },
  };
}
