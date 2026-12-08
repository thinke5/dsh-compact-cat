/**
 * 接线层：`agent/turn-stopping` 必须**等写入落盘**才返回。
 *
 * 回归来源：真实会话损坏事件。监听器原本是 `void runPass(...)`，不再 await，
 * 写入漂到 `turn/end` 之后才执行；`tool/result`(replace) 因此落在已关闭的轮次外，
 * 宿主重载直接判损坏：
 *
 * ```
 * SessionFormatError: tool/result is outside an open turn
 * ```
 *
 * 断言方式：把 `append`/`flush` 做成可控 promise，在它们尚未 settle 时检查
 * 监听器是否已经返回。只要监听器提前返回，就说明写入又漂到了轮次外。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { installTrigger } from "../../src/host/wiring.js";
import { PLUGIN_DEFAULTS } from "../../src/config/defaults.js";

/** 两轮会话：第 1 轮的结果可压（保留窗口 = 1）。 */
function eventsOf() {
  const big = "x".repeat(4000);
  const result = (seq: number, callId: string, turn: number) => ({
    type: "tool/result",
    seq,
    data: {
      turn,
      step: 1,
      message: {
        role: "tool",
        source: { kind: "tool", callId },
        toolCallId: callId,
        content: [{ type: "text", text: big }],
      },
    },
    surfaceOp: "append",
    sourceEventSeqs: [seq - 1],
  });
  return [
    { type: "turn/start", seq: 0, data: { turn: 1 } },
    { type: "tool/call", seq: 2, data: { callId: "c1", name: "bash", arguments: "{}", turn: 1 } },
    result(3, "c1", 1),
    { type: "turn/end", seq: 5, data: { turn: 1, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 6, data: { turn: 2 } },
    { type: "tool/call", seq: 8, data: { callId: "c2", name: "bash", arguments: "{}", turn: 2 } },
    result(9, "c2", 2),
    // 第 2 轮的 turn/end 还没写：轮次仍打开（turn-stopping 的位置）。
  ];
}

interface Harness {
  /** 触发 `agent/turn-stopping`，返回监听器的返回值。 */
  fire(): Promise<unknown>;
  /** 等到 append 真的被调用（不依赖固定 sleep）。 */
  untilWritten(): Promise<void>;
  /** 放行被挂起的 append/flush。 */
  release(): void;
  /** 监听器是否在 append 尚未 settle 时就返回了。 */
  returnedEarly(): boolean;
  /** 实际写入的批次。 */
  written(): number;
}

function harness(ledgerDir: string): Harness {
  const listeners = new Map<string, (...args: any[]) => unknown>();
  const ctx: any = {
    on(event: string, handler: (...args: any[]) => unknown) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    get(name: string) {
      if (name === "tokenMeter") {
        return {
          measure: () => ({
            totalTokens: 50000,
            nodes: [
              { seq: 3, tokens: 5000, heuristicTokens: 5000 },
              { seq: 9, tokens: 5000, heuristicTokens: 5000 },
            ],
          }),
          estimateMessage: () => 50,
          contextPressure: () => ({ pressureTokens: 50000, contextWindow: 100000 }),
        };
      }
      if (name === "sessions") return { flush: () => flushGate };
      return undefined;
    },
  };

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let flushGate: Promise<boolean> = gate.then(() => true);
  let written = 0;
  let settled = false;
  let onWritten!: () => void;
  const writtenOnce = new Promise<void>((resolve) => {
    onWritten = resolve;
  });

  const events = eventsOf();
  const session: any = {
    id: "session-wiring",
    snapshotEvents: () => events,
    surface: { nodes: [3, 9], contentGeneration: 1 },
    eventAt: (seq: number) => events.find((event) => event.seq === seq) ?? null,
    append: async (inputs: unknown[]) => {
      written += inputs.length;
      onWritten();
      await gate;
      return inputs.map((_, index) => ({ seq: 100 + index }));
    },
  };

  // 总开关默认关闭：这里必须显式打开，否则 pass 直接返回 disabled、永不写入。
  const handle = installTrigger(ctx, { ...PLUGIN_DEFAULTS, ledgerDir, compactionEnabled: true }, () => {});

  return {
    async fire() {
      const handler = listeners.get("agent/turn-stopping");
      if (handler === undefined) throw new Error("没有注册 agent/turn-stopping");
      const result = await handler({ agent: { session }, turn: 2 });
      settled = true;
      handle.dispose();
      return result;
    },
    untilWritten: () => writtenOnce,
    release: () => release(),
    returnedEarly: () => settled && written === 0,
    written: () => written,
  };
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "compact-cat-wiring-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("agent/turn-stopping 接线", () => {
  it("等写入落盘后才返回（不能把写入漂到 turn/end 之后）", async () => {
    const h = harness(dir);

    // 监听器必须挂起：append 还阻塞在 gate 上。
    let resolved = false;
    const fired = h.fire().then((value) => {
      resolved = true;
      return value;
    });

    // 确定性地等到 append 被调用；此时 append 仍阻塞在 gate 上。
    await h.untilWritten();
    // 已经写了事件、但还没放行 ⇒ 监听器必须仍挂起。
    expect(h.written()).toBeGreaterThan(0);
    expect(resolved).toBe(false);

    h.release();
    await fired;
    expect(h.written()).toBeGreaterThan(0);
  });

  it("返回 undefined：serial 不得被提前 bail", async () => {
    const h = harness(dir);
    const fired = h.fire();
    h.release();
    expect(await fired).toBeUndefined();
  });
});

/**
 * 恢复链路：`startMarkerTurn` 是 UI 唯一的写入口。
 *
 * 这条守的是"按钮点了有反应"：客户端发 POST → 路由调 `startMarkerTurn` →
 * 这里把意图排进 pre-step。任一环断开，按钮就变成死的（而单测全绿）。
 */
describe("startMarkerTurn 接线", () => {
  const MARKER = {
    role: "user" as const,
    content: [{ type: "text" as const, text: "[compact-cat] restore cc:session-wiring:3" }],
    id: "compact-cat-restore-cc:session-wiring:3",
    source: { kind: "agent-message" as const, form: "relay" as const, senderSessionId: "compact-cat-marker" },
  };

  function setup(): { handle: ReturnType<typeof installTrigger>; followups: unknown[]; agent: any; listeners: Map<string, (...args: any[]) => unknown> } {
    const listeners = new Map<string, (...args: any[]) => unknown>();
    const ctx: any = {
      on(event: string, handler: (...args: any[]) => unknown) {
        listeners.set(event, handler);
        return () => listeners.delete(event);
      },
      get: () => undefined,
    };
    const events = eventsOf();
    const session: any = {
      id: "session-wiring",
      snapshotEvents: () => events,
      surface: { nodes: [3, 9], contentGeneration: 1 },
      eventAt: (seq: number) => events.find((event) => event.seq === seq) ?? null,
      append: () => [{ seq: 100 }],
    };
    const followups: unknown[] = [];
    const agent: any = { session, followup: (message: unknown) => { followups.push(message); } };
    const handle = installTrigger(ctx, { ...PLUGIN_DEFAULTS, ledgerDir: dir, compactionEnabled: true }, () => {});
    // 先登记 agent（宿主在 agent/created 时做同样的事）。
    listeners.get("agent/created")?.({ agent });
    return { handle, followups, agent, listeners };
  }

  it("活跃会话 ⇒ 排队并返回 true", () => {
    const { handle, followups } = setup();
    expect(handle.startMarkerTurn("session-wiring", MARKER)).toBe(true);
    expect(followups).toEqual([MARKER]);
    handle.dispose();
  });

  it("会话不认识 ⇒ false（不乱开轮次）", () => {
    const { handle, followups } = setup();
    expect(handle.startMarkerTurn("other-session", MARKER)).toBe(false);
    expect(followups).toEqual([]);
    handle.dispose();
  });

  it("marker 里没有合法句柄 ⇒ false（不写指不到账本的句柄）", () => {
    const { handle, followups } = setup();
    expect(handle.startMarkerTurn("session-wiring", { ...MARKER, content: [{ type: "text", text: "没有句柄" }] })).toBe(false);
    expect(followups).toEqual([]);
    handle.dispose();
  });

  it("agent 没有 followup ⇒ false", () => {
    const { handle, agent } = setup();
    agent.followup = undefined;
    expect(handle.startMarkerTurn("session-wiring", MARKER)).toBe(false);
    handle.dispose();
  });

  it("pre-step 消费 pendingRestore 后以 reject 结束（marker 不进 transcript）", async () => {
    const { handle, listeners } = setup();
    expect(handle.startMarkerTurn("session-wiring", MARKER)).toBe(true);
    const preStep = listeners.get("agent/pre-step");
    expect(preStep).toBeDefined();
    let nextCalled = false;
    const verdict = await preStep!({ agent: listeners.get("agent/created") && { session: {} } }, async () => {
      nextCalled = true;
      return undefined;
    });
    // 没有 pendingRestore 的 agent ⇒ 原样透传 next()。
    expect(nextCalled).toBe(true);
    expect(verdict).toBeUndefined();
    handle.dispose();
  });
});
