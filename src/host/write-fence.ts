/**
 * 写路由围栏：与只读 `fence()` **不是同一套**。
 *
 * 只读围栏对非 GET/HEAD 直接 405（`routes.ts` L156–168），`installRoutes` 的
 * `methods` 硬编码 `["GET","HEAD"]`。恢复会写宿主会话日志，所以需要单独一套：
 *
 * - POST + `requestRejection` 鉴权；
 * - **强制**同源 Origin（缺失即拒——只读围栏允许 Origin 缺失，写路由不行）；
 * - `sec-fetch-site` 必须是 `same-origin`（不是 `none`/`same-site`）；
 * - 自定义头（`x-compact-cat-restore`）——防简单请求 CSRF（浏览器不会自动带）；
 * - body 大小上限；
 * - `Idempotency-Key`（幂等：同一个 key 重复提交只执行一次）；
 * - 速率限制。
 *
 * 纯函数 + 注入式状态：限流与幂等表由调用方持有，方便测试。
 */

/** 写请求的 body 上限：恢复只需要一个句柄，不该收到大 payload。 */
export const MAX_BODY_BYTES = 4 * 1024;

/** 幂等键的长度上限。 */
const MAX_IDEMPOTENCY_KEY = 200;

/** 速率限制：窗口内最多几次写。 */
export const RATE_LIMIT = Object.freeze({ windowMs: 60_000, max: 6 });

/** 写围栏需要的最小请求形状。 */
export interface WriteRequest {
  method?: string;
  headers: Record<string, string | undefined>;
  url?: string;
}

/** 宿主连接服务（鉴权）。 */
export interface WriteConnection {
  requestRejection?(request: unknown): number | undefined;
}

/** 幂等与限流状态（调用方持有）。 */
export interface WriteGuardState {
  /** 幂等键 → 已执行的结果（JSON 文本）。 */
  done: Map<string, string>;
  /** 限流窗口内的写入时间戳。 */
  hits: number[];
}

export function createWriteGuardState(): WriteGuardState {
  return { done: new Map(), hits: [] };
}

/** 写围栏的判定结果。 */
export type WriteVerdict =
  | { ok: true; idempotencyKey: string }
  | { ok: false; status: number; reason: string };

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i;

function hostOf(request: WriteRequest): string | undefined {
  const value = request.headers["host"];
  if (value !== undefined) return value;
  if (request.url === undefined) return undefined;
  try {
    return new URL(request.url).host;
  } catch {
    return undefined;
  }
}

/**
 * 判定一个写请求是否放行。
 *
 * `now` 由调用方传入（不读时钟），`state` 由调用方持有 ⇒ 纯函数可测。
 */
export function writeFence(
  request: WriteRequest,
  connection: WriteConnection | undefined,
  state: WriteGuardState,
  now: number,
): WriteVerdict {
  // ── 方法：只接受 POST ────────────────────────────────────────
  if (request.method !== "POST") {
    return { ok: false, status: 405, reason: "只接受 POST" };
  }

  // ── Host 必须是回环（防 DNS rebinding）────────────────────────
  const host = hostOf(request);
  if (host === undefined || !LOOPBACK.test(host)) {
    return { ok: false, status: 403, reason: "Host 必须是回环地址" };
  }

  // ── Origin 必须存在且同源（缺失即拒）─────────────────────────
  const origin = request.headers["origin"];
  if (origin === undefined) {
    return { ok: false, status: 403, reason: "缺少 Origin 头" };
  }
  if (origin !== `http://${host}` && origin !== `https://${host}`) {
    return { ok: false, status: 403, reason: "Origin 与 Host 不同源" };
  }

  // ── sec-fetch-site 必须是 same-origin ────────────────────────
  const site = request.headers["sec-fetch-site"];
  if (site !== "same-origin") {
    return { ok: false, status: 403, reason: `sec-fetch-site 必须是 same-origin，实际是 ${site ?? "缺失"}` };
  }

  // ── 自定义头：防简单请求 CSRF ────────────────────────────────
  if (request.headers["x-compact-cat-restore"] !== "1") {
    return { ok: false, status: 403, reason: "缺少 x-compact-cat-restore 头" };
  }

  // ── 幂等键 ──────────────────────────────────────────────────
  const key = request.headers["idempotency-key"];
  if (key === undefined || key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY) {
    return { ok: false, status: 400, reason: "缺少或过长的 Idempotency-Key" };
  }

  // ── 速率限制 ────────────────────────────────────────────────
  const windowStart = now - RATE_LIMIT.windowMs;
  state.hits = state.hits.filter((at) => at > windowStart);
  if (state.hits.length >= RATE_LIMIT.max) {
    return { ok: false, status: 429, reason: `每分钟最多 ${RATE_LIMIT.max} 次恢复` };
  }

  // ── 鉴权（宿主连接服务是浏览器 cookie 的权威）───────────────
  if (typeof connection?.requestRejection === "function") {
    const rejection = connection.requestRejection(request);
    if (rejection !== undefined) {
      return { ok: false, status: rejection, reason: "宿主鉴权拒绝" };
    }
  }

  return { ok: true, idempotencyKey: key };
}

/** 记一次写入（放行后调用，占用限流配额）。 */
export function noteWrite(state: WriteGuardState, now: number): void {
  state.hits.push(now);
}

/** 幂等命中：返回上次的结果文本。 */
export function idempotentHit(state: WriteGuardState, key: string): string | undefined {
  return state.done.get(key);
}

/** 记一次幂等结果。 */
export function rememberIdempotent(state: WriteGuardState, key: string, result: string): void {
  // 只保留最近若干条：幂等表不能无限增长。
  if (state.done.size >= 64) {
    const oldest = state.done.keys().next().value;
    if (oldest !== undefined) state.done.delete(oldest);
  }
  state.done.set(key, result);
}

/** body 大小检查。 */
export function bodyTooLarge(bytes: number): boolean {
  return bytes > MAX_BODY_BYTES;
}
