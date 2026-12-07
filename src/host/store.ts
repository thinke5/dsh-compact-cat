/**
 * host 端取数：把会话事件整理成上下文树，并提供按 seq 取原文。
 * 只读；不注册任何路由（路由在 routes.ts），不在读取路径上做任何写入。
 *
 * 边界纪律：会话事件是磁盘上的外部数据，在这里一次性解析成普通 JSON 形状；
 * 解析失败或读取失败一律抛出，由路由层决定回 500 并写诊断——不伪装成"会话不存在"，
 * 否则现场只会看到一个 404，读取为什么失败无从判断。
 */
import { tokenMeterOf, type Session } from "../host/adapter.js";
import { writeTrace } from "./routes.js";
import { buildDetail } from "../trajectory/detail.js";
import { projectTrajectory } from "../trajectory/project.js";
import type { RawEvent, SurfaceOp } from "../trajectory/events.js";
import type { DetailView, TrajectorySnapshot } from "../trajectory/types.js";

export interface SourceOptions {
  /** 首屏加载最近多少轮，默认取插件配置 recentTurns。 */
  recentTurns: number;
}

/** 宿主会话的最小读面：只关心事件快照，取数不依赖宿主的其它方法。 */
export interface SessionLike {
  snapshotEvents(): readonly unknown[];
  /** 会话头（第一条 `session` 事件），工作区根目录 `cwd` 从这里读。 */
  header?: { cwd?: string };
}

/** 宿主上下文上读取会话与计量的最小面。 */
export interface HostCtx {
  sessions?: { get?(id: string): SessionLike | undefined };
  tokenMeter?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 取值对象统一拍平成普通数据，投影函数只认普通 JSON 形状。
 *
 * seq 必须是有限整数：它是条目 id、遮蔽区间比较与详情查找的键，
 * `NaN` 会让这些比较永远失配。非法事件在这里丢弃并记一条诊断。
 */
function toRawEvents(session: SessionLike): RawEvent[] {
  const kept: RawEvent[] = [];
  let dropped = 0;
  for (const event of session.snapshotEvents()) {
    if (!isRecord(event)) {
      dropped += 1;
      continue;
    }
    const seq = event.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
      dropped += 1;
      continue;
    }
    kept.push({
      type: String(event.type),
      seq,
      time: typeof event.time === "number" ? event.time : undefined,
      data: isRecord(event.data) ? event.data : undefined,
      surfaceOp: event.surfaceOp as SurfaceOp | undefined,
      sourceEventSeqs: Array.isArray(event.sourceEventSeqs)
        ? event.sourceEventSeqs.filter((value): value is number => typeof value === "number")
        : undefined,
    });
  }
  if (dropped > 0) writeTrace(`会话里有 ${dropped} 条事件的 seq 不是有限整数，已丢弃`);
  return kept;
}

/**
 * 宿主计量：seq → token。计量不可用或抛错时退回字符估算，并把原因写进诊断——
 * 两种降级原因在界面上都表现为"估算"，但可不可信必须留痕。
 */
function meterMap(ctx: HostCtx, session: SessionLike): Map<number, number> | undefined {
  const meter = tokenMeterOf(ctx);
  if (meter === undefined) return undefined;
  try {
    const measured = meter.measure(session as unknown as Session);
    return new Map(measured.nodes.map((node) => [node.seq, node.tokens]));
  } catch (error) {
    writeTrace(`宿主 token 计量失败，改用字符估算：${messageOf(error)}`);
    return undefined;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface Store {
  /** 会话是否仍可读；false 时路由返回 404。读取失败会抛出，由路由回 500。 */
  has(sessionId: string): boolean;
  snapshot(sessionId: string, recentTurns?: number): TrajectorySnapshot | undefined;
  detail(sessionId: string, seq: number, subCallId?: string): DetailView | undefined;
}

export function createStore(ctx: HostCtx, options: SourceOptions): Store {
  /**
   * 一次请求只取一次会话：多次 `get` 之间会话可能被释放，
   * 会出现"has 说有、snapshot 取不到"的错乱。
   */
  const sessionOf = (sessionId: string): SessionLike | undefined => {
    const store = ctx.sessions;
    if (!store || typeof store.get !== "function") return undefined;
    return store.get(sessionId);
  };
  return {
    has: (sessionId) => sessionOf(sessionId) !== undefined,
    snapshot(sessionId, recentTurns) {
      const session = sessionOf(sessionId);
      if (session === undefined) return undefined;
      const snapshot = projectTrajectory(toRawEvents(session), {
        recentTurns: recentTurns ?? options.recentTurns,
        meter: meterMap(ctx, session),
        // 读不到就按"没有工作区"处理：路径原样显示，比显示成半截路径安全。
        cwd: session.header?.cwd,
      });
      return { ...snapshot, session: { ...snapshot.session, id: sessionId } };
    },
    detail(sessionId, seq, subCallId) {
      const session = sessionOf(sessionId);
      if (session === undefined) return undefined;
      return buildDetail(toRawEvents(session), seq, { subCallId });
    },
  };
}
