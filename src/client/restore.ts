/**
 * 恢复请求的浏览器侧。
 *
 * 写路由与只读围栏**不是同一套**：只读围栏对非 GET/HEAD 直接 405，
 * 写路由要 POST + 强制同源 Origin + 自定义头 + `Idempotency-Key`。
 *
 * UI **只发意图**：真正的写入由 marker turn 在宿主侧执行（`recall/restore.ts`），
 * 客户端不允许直接改写会话。
 */
import { HttpError } from "./failure.js";
import type { FetchLike } from "./api.js";

export const RESTORE_PATH = "/api/compact-cat/restore";

/** 恢复请求的响应。 */
export interface RestoreAnswer {
  /** 是否已进入 marker turn（不等于已写入：写入结果在轮次结束后才确定）。 */
  accepted: boolean;
  reason?: string;
}

/** 生成幂等键：同一次点击重复提交只执行一次。 */
export function idempotencyKey(handle: string, nonce: number): string {
  return `restore:${handle}:${nonce}`;
}

/**
 * 发一次恢复请求。
 *
 * `x-compact-cat-restore: 1` 是防简单请求 CSRF 的自定义头：
 * 浏览器不会自动带它，跨站表单提交无法伪造。
 */
export async function requestRestore(
  fetchImpl: FetchLike & ((input: string, init?: RequestInit) => Promise<Response>),
  sessionId: string,
  handle: string,
  nonce: number,
  signal?: AbortSignal,
): Promise<RestoreAnswer> {
  const response = await fetchImpl(RESTORE_PATH, {
    method: "POST",
    cache: "no-store",
    signal,
    headers: {
      "content-type": "application/json",
      "x-compact-cat-restore": "1",
      "idempotency-key": idempotencyKey(handle, nonce),
    },
    body: JSON.stringify({ session: sessionId, handle }),
  });
  if (!response.ok) throw new HttpError(response.status, "restore");
  const value = (await response.json()) as unknown;
  if (typeof value !== "object" || value === null) {
    return { accepted: false, reason: "响应不是对象" };
  }
  const accepted = (value as { accepted?: unknown }).accepted;
  const reason = (value as { reason?: unknown }).reason;
  return {
    accepted: accepted === true,
    ...(typeof reason === "string" ? { reason } : {}),
  };
}
