import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { createStore } from "../../src/host/store.js";
import { setTraceSink } from "../../src/host/routes.js";
import type { RawEvent } from "../../src/trajectory/events.js";

const fixture = fileURLToPath(new URL("../fixtures/session-mini.jsonl", import.meta.url));

function events(): RawEvent[] {
  return readFileSync(fixture, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RawEvent)
    .filter((event) => event.type !== "session");
}

function content() {
  return { snapshotEvents: () => events() };
}

/** 临时接管诊断通道，返回还原函数。 */
function captureTrace(lines: string[]): () => void {
  return setTraceSink((message) => {
    lines.push(message);
  });
}

describe("store 的会话读取", () => {
  it("一次请求只取一次会话", () => {
    let calls = 0;
    const store = createStore(
      {
        sessions: {
          get: (id) => {
            calls += 1;
            return id === "s1" ? content() : undefined;
          },
        },
      },
      { recentTurns: 20 },
    );
    store.snapshot("s1");
    expect(calls).toBe(1);
  });

  it("会话不存在时 has 为 false，snapshot 为 undefined", () => {
    const store = createStore({ sessions: { get: () => undefined } }, { recentTurns: 20 });
    expect(store.has("nope")).toBe(false);
    expect(store.snapshot("nope")).toBeUndefined();
  });

  it("读取抛错时抛出而不是伪装成不存在：路由据此回 500 并留诊断", () => {
    const store = createStore(
      {
        sessions: {
          get: () => {
            throw new Error("sessions blew up");
          },
        },
      },
      { recentTurns: 20 },
    );
    expect(() => store.has("s1")).toThrow("sessions blew up");
    expect(() => store.snapshot("s1")).toThrow("sessions blew up");
  });

  it("事件快照抛错时同样抛出，不吞成 404", () => {
    const store = createStore(
      {
        sessions: {
          get: () => ({
            snapshotEvents: () => {
              throw new Error("snapshot blew up");
            },
          }),
        },
      },
      { recentTurns: 20 },
    );
    expect(() => store.snapshot("s1")).toThrow("snapshot blew up");
  });

  it("没有 sessions 服务时按不存在处理，不抛", () => {
    const store = createStore({}, { recentTurns: 20 });
    expect(store.has("s1")).toBe(false);
    expect(store.snapshot("s1")).toBeUndefined();
  });
  it("从会话头读工作区根目录，行首签名去掉该前缀", () => {
    const cwd = "/Users/xinge/Documents/code/github/thinke5/dsh-compact-cat";
    const store = createStore(
      {
        sessions: {
          get: () => ({
            header: { cwd },
            snapshotEvents: () => [
              {
                type: "tool/call",
                seq: 1,
                data: {
                  turn: 1,
                  callId: "c1",
                  name: "read",
                  arguments: JSON.stringify({ file_path: `${cwd}/tests/host/store.test.ts` }),
                },
              },
            ],
          }),
        },
      },
      { recentTurns: 20 },
    );
    const item = store.snapshot("s1")?.turns[0]?.items[0];
    expect(item?.label).toBe("read tests/host/store.test.ts");
  });

  it("没有会话头时路径原样显示，不猜工作区", () => {
    const store = createStore(
      {
        sessions: {
          get: () => ({
            snapshotEvents: () => [
              {
                type: "tool/call",
                seq: 1,
                data: {
                  turn: 1,
                  callId: "c1",
                  name: "read",
                  arguments: JSON.stringify({ file_path: "/abs/a.ts" }),
                },
              },
            ],
          }),
        },
      },
      { recentTurns: 20 },
    );
    expect(store.snapshot("s1")?.turns[0]?.items[0]?.label).toBe("read /abs/a.ts");
  });
});

describe("store 的事件边界", () => {
  it("丢弃 seq 不是有限整数的事件，并记一条诊断", () => {
    const lines: string[] = [];
    const restore = captureTrace(lines);
    try {
      const store = createStore(
        {
          sessions: {
            get: () => ({
              snapshotEvents: () => [
                ...events(),
                { type: "tool/call", seq: Number.NaN, data: {} },
                { type: "tool/call", data: {} },
                { type: "tool/call", seq: "12", data: {} },
              ],
            }),
          },
        },
        { recentTurns: 20 },
      );
      const snapshot = store.snapshot("s1");
      // 夹具里 11 个调用，畸形事件一条都不该进来。
      expect(snapshot?.stats.calls).toBe(11);
      expect(lines.join("\n")).toContain("seq");
    } finally {
      restore();
    }
  });

  it("计量失败时降级为估算，并把原因写进诊断", () => {
    const lines: string[] = [];
    const restore = captureTrace(lines);
    try {
      const store = createStore(
        {
          sessions: { get: () => content() },
          get: (name: string) =>
            name === "tokenMeter"
              ? {
                  measure: () => {
                    throw new Error("meter blew up");
                  },
                }
              : undefined,
        } as never,
        { recentTurns: 20 },
      );
      const snapshot = store.snapshot("s1");
      expect(snapshot?.measurement).toBe("estimate");
      expect(lines.join("\n")).toContain("meter blew up");
    } finally {
      restore();
    }
  });

  it("宿主计量可用时用宿主计量", () => {
    const store = createStore(
      {
        sessions: { get: () => content() },
        get: (name: string) =>
          name === "tokenMeter"
            ? { measure: () => ({ nodes: [{ seq: 8, tokens: 4242 }] }) }
            : undefined,
      } as never,
      { recentTurns: 20 },
    );
    expect(store.snapshot("s1")?.measurement).toBe("meter");
  });
});
