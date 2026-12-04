import { describe, expect, it } from "vite-plus/test";
import {
  BACKOFF_CAP,
  PAGE,
  POLL_INTERVAL,
  REQUEST_TIMEOUT,
  backoffDelay,
  nextTurnsParam,
  shouldFetch,
  timeoutSignal,
} from "../../src/client/poll.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("取数轮数参数", () => {
  it("已加载 30 轮时点一次，不能请求少于 30 + PAGE", () => {
    expect(nextTurnsParam(30, 0, PAGE)).toBe(50);
    expect(nextTurnsParam(30, 20, PAGE)).toBe(50);
  });

  it("已经在显式窗口里时按当前量再加一页", () => {
    expect(nextTurnsParam(20, 20, PAGE)).toBe(40);
    expect(nextTurnsParam(40, 40, PAGE)).toBe(60);
  });

  it("什么都不确定时退回一页", () => {
    expect(nextTurnsParam(0, 0, PAGE)).toBe(PAGE);
  });

  it("结果永远不小于已加载轮数加一页（列表不会变短）", () => {
    for (const loaded of [0, 1, 20, 30, 100]) {
      for (const current of [0, 10, 20, 50]) {
        expect(nextTurnsParam(loaded, current, PAGE)).toBeGreaterThanOrEqual(loaded + PAGE);
      }
    }
  });
});

describe("是否发起取数", () => {
  it("没有会话或会话为空串时不取数", () => {
    expect(shouldFetch(undefined, true)).toBe(false);
    expect(shouldFetch("", true)).toBe(false);
  });

  it("面板不可见时不取数", () => {
    expect(shouldFetch("s1", false)).toBe(false);
  });

  it("有会话且可见时取数", () => {
    expect(shouldFetch("s1", true)).toBe(true);
  });
});

describe("轮询退避", () => {
  it("连续失败时间隔递增", () => {
    expect(backoffDelay(1)).toBe(POLL_INTERVAL);
    expect(backoffDelay(2)).toBe(POLL_INTERVAL * 2);
    expect(backoffDelay(3)).toBe(POLL_INTERVAL * 4);
    expect(backoffDelay(2)).toBeGreaterThan(backoffDelay(1));
  });

  it("有上限，不会无限拉长", () => {
    expect(backoffDelay(20)).toBe(BACKOFF_CAP);
    expect(backoffDelay(1000)).toBe(BACKOFF_CAP);
  });

  it("没有失败时用基础间隔", () => {
    expect(backoffDelay(0)).toBe(POLL_INTERVAL);
    expect(backoffDelay(-1)).toBe(POLL_INTERVAL);
  });

  it("上限小于基础间隔时以上限为准", () => {
    expect(backoffDelay(1, 2000, 500)).toBe(500);
  });
});

describe("请求超时信号", () => {
  it("到点自动中止，并标记为超时", async () => {
    const handle = timeoutSignal(undefined, 20);
    expect(handle.signal.aborted).toBe(false);
    await sleep(60);
    expect(handle.signal.aborted).toBe(true);
    expect(handle.timedOut()).toBe(true);
    handle.dispose();
  });

  it("外层信号中止会透传，且不记成超时", async () => {
    const outer = new AbortController();
    const handle = timeoutSignal(outer.signal, REQUEST_TIMEOUT);
    outer.abort();
    expect(handle.signal.aborted).toBe(true);
    expect(handle.timedOut()).toBe(false);
    handle.dispose();
  });

  it("外层已经中止时立即中止", () => {
    const outer = new AbortController();
    outer.abort();
    const handle = timeoutSignal(outer.signal, REQUEST_TIMEOUT);
    expect(handle.signal.aborted).toBe(true);
    handle.dispose();
  });

  it("dispose 之后不再触发中止（挂起的请求不会拖住轮询）", async () => {
    const handle = timeoutSignal(undefined, 20);
    handle.dispose();
    await sleep(60);
    expect(handle.signal.aborted).toBe(false);
  });
});
