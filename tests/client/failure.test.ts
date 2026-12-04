import { describe, expect, it } from "vite-plus/test";
import {
  PENDING_ATTEMPTS,
  HttpError,
  hintKeyOf,
  isAuthStatus,
  isPendingStatus,
  isRetryablePending,
  nextDelay,
  statusOf,
} from "../../src/client/failure.js";
import { BACKOFF_CAP, POLL_INTERVAL } from "../../src/client/poll.js";

/**
 * 重启后首帧的 404 有两种来源，都属于“稍后重试就好”：
 * - 会话还没进入宿主会话表（`store.has` 为 false，路由回 `session not found`）；
 * - 面板挂载早于插件路由注册，宿主 `/api` 前缀对未注册路径回 404。
 * 刷新一次后两者都已就绪，所以之前表现为“先失败、刷新后成功”。
 */
describe("失败分类", () => {
  it("从 HttpError 里取状态码，其它错误没有状态码", () => {
    expect(statusOf(new HttpError(404, "trajectory"))).toBe(404);
    expect(statusOf(new Error("network down"))).toBeUndefined();
    expect(statusOf("boom")).toBeUndefined();
    expect(statusOf(undefined)).toBeUndefined();
  });

  it("HttpError 的消息保留 `标签 状态码` 的形状", () => {
    expect(new HttpError(404, "trajectory").message).toBe("trajectory 404");
  });

  it("404 是暂态，401/403 是凭据问题", () => {
    expect(isPendingStatus(404)).toBe(true);
    expect(isPendingStatus(500)).toBe(false);
    expect(isPendingStatus(401)).toBe(false);
    expect(isAuthStatus(401)).toBe(true);
    expect(isAuthStatus(403)).toBe(true);
    expect(isAuthStatus(404)).toBe(false);
  });
});

describe("暂态 404 的重试", () => {
  it("前几次 404 不报失败，继续按基础间隔重试", () => {
    expect(isRetryablePending(404, 1)).toBe(true);
    expect(isRetryablePending(404, PENDING_ATTEMPTS)).toBe(true);
    expect(nextDelay(404, 1)).toBe(POLL_INTERVAL);
    expect(nextDelay(404, PENDING_ATTEMPTS)).toBe(POLL_INTERVAL);
  });

  it("超过重试上限后仍 404，就当读取失败报出来", () => {
    expect(isRetryablePending(404, PENDING_ATTEMPTS + 1)).toBe(false);
  });

  it("非 404 的失败一律立即按退避处理", () => {
    expect(isRetryablePending(500, 1)).toBe(false);
    expect(isRetryablePending(undefined, 1)).toBe(false);
    expect(nextDelay(500, 1)).toBe(POLL_INTERVAL);
    expect(nextDelay(500, 2)).toBe(POLL_INTERVAL * 2);
    expect(nextDelay(500, 20)).toBe(BACKOFF_CAP);
  });
});

describe("失败提示文案", () => {
  it("只有 401/403 才提示登录凭据", () => {
    expect(hintKeyOf(401)).toBe("state.errorHintAuth");
    expect(hintKeyOf(403)).toBe("state.errorHintAuth");
  });

  it("404 与其它失败给通用提示，不再误导成登录问题", () => {
    expect(hintKeyOf(404)).toBe("state.errorHint");
    expect(hintKeyOf(500)).toBe("state.errorHint");
    expect(hintKeyOf(undefined)).toBe("state.errorHint");
  });
});
