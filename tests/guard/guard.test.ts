/**
 * Guard 12 项预校验与 breaker。
 *
 * 重点覆盖 M0 实测发现的那三项：`session.append` 完全不管轮次开关、prune span、
 * 受保护头，损坏要到下次重载才暴露 —— 所以 guard 必须自己拦。
 */
import { describe, expect, it } from "vite-plus/test";
import {
  BREAKER_THRESHOLD,
  createBreaker,
  hasOpenCompaction,
  turnIsOpen,
  validatePlan,
  type GuardConfig,
  type GuardEvent,
  type PlannedEdit,
} from "../../src/guard/index.js";

const CONFIG: GuardConfig = {
  minGainTokens: 2000,
  maxEditsPerPass: 32,
  urgentRatio: 0.9,
};

function call(seq: number, turn = 1): GuardEvent {
  return { type: "tool/call", seq, data: { callId: `call-${seq}`, name: "bash", arguments: "{}", turn } };
}

function result(seq: number, callSeq: number, text = "原文"): GuardEvent {
  return {
    type: "tool/result",
    seq,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: "tool",
        source: { kind: "tool", callId: `call-${callSeq}` },
        toolCallId: `call-${callSeq}`,
        content: [{ type: "text", text }],
      },
    },
    surfaceOp: "append",
    sourceEventSeqs: [callSeq],
  };
}

/** 一个合法的小会话：轮次开着、一个可压的 tool/result。 */
function baseEvents(): GuardEvent[] {
  return [
    { type: "turn/start", seq: 0, data: { turn: 1 } },
    { type: "step/start", seq: 1, data: { turn: 1, step: 1 } },
    call(2),
    result(3, 2),
    { type: "step/end", seq: 4, data: { turn: 1, step: 1 } },
  ];
}

function edit(over: Partial<PlannedEdit> = {}): PlannedEdit {
  const original = result(3, 2);
  return {
    seq: 3,
    callSeq: 2,
    handle: "cc:session-a:3",
    policy: "bash/placeholder",
    originalData: original.data ?? {},
    originalContent: [{ type: "text", text: "原文" }],
    originalTokens: 5000,
    placeholderContent: [{ type: "text", text: "[占位]" }],
    placeholderTokens: 200,
    ...over,
  };
}

function deps(over: Partial<Parameters<typeof validatePlan>[1]> = {}): Parameters<typeof validatePlan>[1] {
  return {
    events: baseEvents(),
    surface: [3],
    ledgerWritable: true,
    freedTokens: 4800,
    hostCompactionOpen: false,
    ...over,
  };
}

describe("turnIsOpen / hasOpenCompaction", () => {
  it("turn/start 之后未 end ⇒ 打开", () => {
    expect(turnIsOpen([{ type: "turn/start", seq: 0, data: { turn: 1 } }])).toBe(true);
  });

  it("turn/end 之后 ⇒ 关闭", () => {
    expect(
      turnIsOpen([
        { type: "turn/start", seq: 0, data: { turn: 1 } },
        { type: "turn/end", seq: 1, data: { turn: 1 } },
      ]),
    ).toBe(false);
  });

  it("多轮：看最后状态", () => {
    expect(
      turnIsOpen([
        { type: "turn/start", seq: 0, data: { turn: 1 } },
        { type: "turn/end", seq: 1, data: { turn: 1 } },
        { type: "turn/start", seq: 2, data: { turn: 2 } },
      ]),
    ).toBe(true);
  });

  it("未配对 compaction/start ⇒ 在飞", () => {
    expect(hasOpenCompaction([{ type: "compaction/start", seq: 0, data: {} }])).toBe(true);
  });

  it("start + end ⇒ 已闭合", () => {
    expect(
      hasOpenCompaction([
        { type: "compaction/start", seq: 0, data: {} },
        { type: "compaction/end", seq: 1, data: {} },
      ]),
    ).toBe(false);
  });

  it("session/end-seed 解除孤儿 start", () => {
    expect(
      hasOpenCompaction([
        { type: "compaction/start", seq: 0, data: {} },
        { type: "session/end-seed", seq: 1, data: {} },
      ]),
    ).toBe(false);
  });
});

describe("validatePlan 通过路径", () => {
  it("合法计划通过", () => {
    const result = validatePlan([edit()], deps(), CONFIG);
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("压力越过 urgentRatio 时只放宽下限，仍要求净收益为正", () => {
    const urgent = { ...CONFIG, pressureRatio: 0.95 };
    // 净收益低于 minGainTokens 但为正 ⇒ urgent 下通过。
    expect(validatePlan([edit()], deps({ freedTokens: 100 }), urgent).ok).toBe(true);
    // 净收益不为正 ⇒ 仍然拒绝。
    expect(validatePlan([edit()], deps({ freedTokens: 0 }), urgent).ok).toBe(false);
  });
});

describe("V4 关系层三项（append 不管，guard 必须自己拦）", () => {
  it("12a：轮次已关闭 ⇒ 拒绝", () => {
    const events = [...baseEvents(), { type: "turn/end", seq: 5, data: { turn: 1 } }];
    const result = validatePlan([edit()], deps({ events }), CONFIG);
    expect(result.ok).toBe(false);
    expect(result.failures.some((f) => f.check === 12 && f.reason.includes("轮次已关闭"))).toBe(true);
  });

  it("12b：tail 有未配对 compaction/start ⇒ 拒绝", () => {
    const events = [...baseEvents(), { type: "compaction/start", seq: 5, data: { compactionId: "h" } }];
    const result = validatePlan([edit()], deps({ events }), CONFIG);
    expect(result.failures.some((f) => f.check === 12)).toBe(true);
  });

  it("12b：deps 标记宿主压缩在飞 ⇒ 拒绝", () => {
    const result = validatePlan([edit()], deps({ hostCompactionOpen: true }), CONFIG);
    expect(result.failures.some((f) => f.check === 12)).toBe(true);
  });

  it("12c：目标是受保护头 ⇒ 拒绝（两处都拦）", () => {
    const result = validatePlan([edit()], deps({ protectedHead: 3 }), CONFIG);
    expect(result.failures.some((f) => f.check === 3)).toBe(true);
    expect(result.failures.some((f) => f.check === 12)).toBe(true);
  });
});

describe("其余校验项", () => {
  it("1：目标不在 surface ⇒ 拒绝", () => {
    const result = validatePlan([edit()], deps({ surface: [] }), CONFIG);
    expect(result.failures.some((f) => f.check === 1)).toBe(true);
  });

  it("1：目标不是 tool/result ⇒ 拒绝", () => {
    const events = baseEvents();
    events[3] = { type: "user/message", seq: 3, data: { role: "user", content: [] }, surfaceOp: "append" };
    const result = validatePlan([edit()], deps({ events }), CONFIG);
    expect(result.failures.some((f) => f.check === 1)).toBe(true);
  });

  it("1：目标是 replace 产物（pruner 截断过）⇒ 拒绝", () => {
    const events = baseEvents();
    events[3] = { ...result(3, 2), surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 } };
    const got = validatePlan([edit()], deps({ events }), CONFIG);
    expect(got.failures.some((f) => f.check === 1 && f.reason.includes("原生 append"))).toBe(true);
  });

  it("1：同一节点在一批里出现两次 ⇒ 拒绝", () => {
    const result = validatePlan([edit(), edit()], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 1 && f.reason.includes("两次"))).toBe(true);
  });

  it("4：配对的 call 不存在 ⇒ 拒绝", () => {
    const events = baseEvents().filter((e) => e.type !== "tool/call");
    const result = validatePlan([edit()], deps({ events }), CONFIG);
    expect(result.failures.some((f) => f.check === 4)).toBe(true);
  });

  it("4：计划里的 callSeq 与日志不符 ⇒ 拒绝", () => {
    const result = validatePlan([edit({ callSeq: 99 })], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 4)).toBe(true);
  });

  it("5：占位不更小 ⇒ 拒绝", () => {
    const result = validatePlan([edit({ placeholderTokens: 5000 })], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 5)).toBe(true);
  });

  it("5：占位不是块数组 ⇒ 拒绝", () => {
    const bad = { ...edit(), placeholderContent: "字符串" } as unknown as PlannedEdit;
    const result = validatePlan([bad], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 5)).toBe(true);
  });

  it("6：原文与日志不一致（被 pruner 改过）⇒ 拒绝", () => {
    const result = validatePlan([edit({ originalContent: [{ type: "text", text: "别的" }] })], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 6)).toBe(true);
  });

  it("7：句柄无法解析 ⇒ 拒绝", () => {
    const result = validatePlan([edit({ handle: "乱写" })], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 7)).toBe(true);
  });

  it("7：句柄指向别的 seq ⇒ 拒绝", () => {
    const result = validatePlan([edit({ handle: "cc:session-a:99" })], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 7)).toBe(true);
  });

  it("8：originalData 与日志不一致 ⇒ 拒绝（宿主会拒 content-only 之外的改动）", () => {
    const result = validatePlan([edit({ originalData: { turn: 999 } })], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 8)).toBe(true);
  });

  it("9：净收益低于下限 ⇒ 拒绝", () => {
    const result = validatePlan([edit()], deps({ freedTokens: 100 }), CONFIG);
    expect(result.failures.some((f) => f.check === 9)).toBe(true);
  });

  it("9：净收益不为正 ⇒ 拒绝（urgent 也不放宽）", () => {
    const result = validatePlan([edit()], deps({ freedTokens: -1 }), { ...CONFIG, pressureRatio: 1 });
    expect(result.failures.some((f) => f.check === 9)).toBe(true);
  });

  it("10：条目数超上限 ⇒ 拒绝", () => {
    const result = validatePlan([edit()], deps(), { ...CONFIG, maxEditsPerPass: 0 });
    expect(result.failures.some((f) => f.check === 10)).toBe(true);
  });

  it("10：空计划 ⇒ 拒绝", () => {
    const result = validatePlan([], deps(), CONFIG);
    expect(result.failures.some((f) => f.check === 10)).toBe(true);
  });

  it("11：账本不可写 ⇒ 拒绝", () => {
    const result = validatePlan([edit()], deps({ ledgerWritable: false }), CONFIG);
    expect(result.failures.some((f) => f.check === 11)).toBe(true);
  });

  it("全有或全无：任一不过整批不应用", () => {
    const result = validatePlan([edit(), edit({ seq: 3, placeholderTokens: 9999 })], deps(), CONFIG);
    expect(result.ok).toBe(false);
  });
});

describe("breaker", () => {
  it("连续两次失败即熔断", () => {
    const breaker = createBreaker();
    expect(breaker.fail()).toBe(false);
    expect(breaker.fail()).toBe(true);
    expect(breaker.tripped).toBe(true);
  });

  it("成功清零计数", () => {
    const breaker = createBreaker();
    breaker.fail();
    breaker.success();
    expect(breaker.fail()).toBe(false);
    expect(breaker.tripped).toBe(false);
  });

  it("阈值可配", () => {
    const breaker = createBreaker(1);
    expect(breaker.fail()).toBe(true);
    expect(BREAKER_THRESHOLD).toBe(2);
  });
});
