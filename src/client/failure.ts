/**
 * 读取失败的分类与重试规则（纯函数，组件只负责绑定）。
 *
 * 为什么单独一档：重启后首帧面板就会取数，而两件事可能都还没就绪——
 * 1. 面板挂载早于插件路由注册：宿主 `/api` 前缀对未注册路径回 404；
 * 2. 会话还没进入宿主会话表：路由里 `store.has` 为 false，回 `session not found`（404）。
 * 两者都是「稍后重试就好」，刷新一次后必然成功——早期直接把 404 当读取失败报出来，
 * 表现为“重启后先显示失败，刷新后成功”。
 */
import { BACKOFF_CAP, POLL_INTERVAL, backoffDelay } from "./poll.js";

/** 携带 HTTP 状态码的读取错误；`message` 保留 `标签 状态码` 的形状便于展示。 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    label: string,
  ) {
    super(`${label} ${status}`);
    this.name = "HttpError";
  }
}

/** 暂态 404 最多重试几次：约 2s + 4s + 8s = 14 秒内会自动恢复，不打扰用户。 */
export const PENDING_ATTEMPTS = 3;

/** 从任意抛出值里取 HTTP 状态码；网络错误等没有状态码，返回 undefined。 */
export function statusOf(reason: unknown): number | undefined {
  return reason instanceof HttpError ? reason.status : undefined;
}

/** 404 在这里是暂态（路由或会话尚未就绪），不是「会话不存在」。 */
export function isPendingStatus(status: number | undefined): boolean {
  return status === 404;
}

/** 401/403 才是凭据问题：只有它们才提示去带 token 的地址打开页面。 */
export function isAuthStatus(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

/**
 * 这次失败该不该继续静默重试。
 *
 * @param status   这次失败的状态码（没有则为 undefined）
 * @param attempts 已经连续 404 的次数（含本次）
 */
export function isRetryablePending(status: number | undefined, attempts: number): boolean {
  return isPendingStatus(status) && attempts <= PENDING_ATTEMPTS;
}

/**
 * 下次重试的间隔：暂态 404 一律按基础间隔（不拉长，路由/会话很快就好），
 * 其余失败按连续次数退避。
 *
 * @param base 基础间隔
 * @param cap  退避上限
 */
export function nextDelay(
  status: number | undefined,
  failures: number,
  base = POLL_INTERVAL,
  cap = BACKOFF_CAP,
): number {
  return isPendingStatus(status) ? base : backoffDelay(failures, base, cap);
}

export type HintKey = "state.errorHint" | "state.errorHintAuth";

/** 失败提示选哪条文案：只有凭据类失败才给登录提示。 */
export function hintKeyOf(status: number | undefined): HintKey {
  return isAuthStatus(status) ? "state.errorHintAuth" : "state.errorHint";
}
