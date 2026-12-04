import { describe, expect, it } from "vite-plus/test";
import { buildDetail } from "../../src/trajectory/detail.js";
import { projectTrajectory } from "../../src/trajectory/project.js";
import type { RawEvent } from "../../src/trajectory/events.js";

/**
 * 契约只留真实产出的字段：恒为 0 的 `output`、从不赋值的 `decision`、
 * 从不产出的 `job` 类别都从类型里去掉，避免读的人以为它们有含义。
 */
describe("领域契约不含死字段", () => {
  it("token 计数只有 input", () => {
    const snapshot = projectTrajectory([
      {
        type: "user/message",
        seq: 1,
        data: { turn: 1, message: { role: "user", content: [{ type: "text", text: "hi" }] } },
      },
    ]);
    const tokens = snapshot.turns[0]!.items[0]!.tokens;
    expect(Object.keys(tokens)).toEqual(["input"]);
    expect(tokens.input).toBeGreaterThan(0);
  });

  it("详情不带 decision 字段", () => {
    const view = buildDetail(
      [{ type: "tool/call", seq: 1, data: { callId: "c", name: "read", arguments: "{}" } }],
      1,
    );
    expect(view).toBeDefined();
    expect("decision" in (view as object)).toBe(false);
  });

  it("条目类别只有真实产出的六种", () => {
    const snapshot = projectTrajectory([
      {
        type: "tool/call",
        seq: 1,
        data: { turn: 1, callId: "c", name: "read", arguments: "{}" },
      },
    ]);
    const kinds = new Set(snapshot.turns.flatMap((turn) => turn.items).map((item) => item.kind));
    for (const kind of kinds) {
      expect(["user", "inject", "assistant", "call", "sub", "compaction"]).toContain(kind);
    }
  });
});

describe("子调用详情不假装切过片段", () => {
  const events: RawEvent[] = [
    { type: "tool/call", seq: 1, data: { callId: "c", name: "run_code", arguments: "{}" } },
    {
      type: "tool/ptc-dispatch",
      seq: 2,
      data: { turn: 1, rootCallId: "c", parentCallId: "c", subCallId: "s1", name: "read" },
    },
  ];

  it("subCallId 只用于标明是哪个子调用，不参与取数", () => {
    const view = buildDetail(events, 2, { subCallId: "s1" });
    expect(view?.label).toContain("s1");
    // 取的仍是这条事件自己的内容，没有假装从父调用里切出过片段。
    expect(view?.kind).toBe("tool/ptc-dispatch");
  });
});
