/**
 * 轮询与翻页的纯函数：要不要取数、这次取多少轮、失败后隔多久再试。
 *
 * 视图只负责把结果绑到 effect 上；这里的每一条规则都有对应测试。
 */

/** 每次翻页追加的轮数。 */
export const PAGE = 20;
/** 轮询的基础间隔（ms）。 */
export const POLL_INTERVAL = 2000;
/** 退避上限（ms）：连续失败时最多等这么久，不能无限拉长。 */
export const BACKOFF_CAP = 30_000;
/** 单次请求的超时（ms）：挂起的请求不能让 `finally` 永远等不到。 */
export const REQUEST_TIMEOUT = 15_000;

/**
 * 这次该向宿主要多少轮。
 *
 * @param loadedTurns  当前已经显示的轮数（服务端返回的 `turnCount`）
 * @param currentTurns 当前显式下发的窗口；0 表示一直在走宿主默认窗口
 * @param page         每次翻页追加的轮数
 *
 * 规则：结果不小于「已加载轮数 + 一页」。宿主默认窗口可能比一页大
 * （配置 `recentTurns > 20`），按固定偏移翻页会让已显示的轮次消失。
 */
export function nextTurnsParam(loadedTurns: number, currentTurns: number, page: number): number {
  const loaded = Number.isFinite(loadedTurns) ? Math.max(0, Math.trunc(loadedTurns)) : 0;
  const current = Number.isFinite(currentTurns) ? Math.max(0, Math.trunc(currentTurns)) : 0;
  return Math.max(current + page, loaded + page);
}

/** 没有会话（undefined 或空串）、或面板不可见时不发请求。 */
export function shouldFetch(sessionId: string | undefined, visible: boolean): boolean {
  return visible && typeof sessionId === "string" && sessionId.length > 0;
}

/**
 * 连续失败后的下次间隔：按 2 的幂递增，封顶到 `cap`。
 *
 * @param failures 连续失败次数；1 表示第一次失败后，按基础间隔重试
 * @param base     基础间隔
 * @param cap      上限
 */
export function backoffDelay(failures: number, base = POLL_INTERVAL, cap = BACKOFF_CAP): number {
  const count = Number.isFinite(failures) ? Math.max(0, Math.trunc(failures)) : 0;
  const delay = base * 2 ** Math.min(Math.max(0, count - 1), 30);
  return Math.min(cap, delay);
}

/** 超时信号句柄：`signal` 交给 fetch，`dispose` 在请求结束后摘掉定时器。 */
export interface TimeoutHandle {
  signal: AbortSignal;
  /** 这次中止是不是超时造成的（外层主动中止不算）。 */
  timedOut(): boolean;
  dispose(): void;
}

/**
 * 把「外层 signal」与「超时」合成一个 signal。
 *
 * 不直接用 `AbortSignal.timeout` / `AbortSignal.any`：两者在较旧的宿主浏览器与
 * 部分 node 版本上都没有，手写一个定时器 + 转发监听最稳，node 下也能构造。
 */
export function timeoutSignal(outer: AbortSignal | undefined, ms: number): TimeoutHandle {
  const controller = new AbortController();
  let timedOut = false;
  const abort = (): void => controller.abort();
  if (outer?.aborted === true) {
    controller.abort();
  } else {
    outer?.addEventListener("abort", abort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", abort);
    },
  };
}
