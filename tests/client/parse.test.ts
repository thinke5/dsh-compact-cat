import { describe, expect, it } from "vite-plus/test";
import { parseDetail, parseSnapshot } from "../../src/client/parse.js";

/**
 * 接口返回值零校验时，`response.json()` 直接 `as` 成领域类型，缺字段要到渲染期才炸，
 * 而且报错位置离原因很远。这里要求解析期就拒绝，并带上字段名。
 */

function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "i1",
    ref: { seq: 1 },
    kind: "call",
    tool: "read",
    label: "read src/a.ts",
    visible: true,
    tokens: { input: 5 },
    children: [],
    ...overrides,
  };
}

function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session: { id: "s1", title: "会话" },
    system: { tokens: 10, tools: [{ name: "read", tokens: 3 }] },
    turns: [
      {
        turn: 1,
        note: "",
        openTokens: 10,
        grewTokens: 5,
        closeTokens: 15,
        items: [item()],
      },
    ],
    turnCount: 1,
    earlierTurns: 0,
    compactions: 0,
    stats: { calls: 1, subs: 0, items: 1, totalTokens: 15 },
    defer: { count: 0, tokens: 0, byTool: [] },
    measurement: "estimate",
    ...overrides,
  };
}

/** 删掉嵌套字段：`stats.calls`、`turns.0.items.0.tokens.input` 之类。 */
function without(value: Record<string, unknown>, path: readonly string[]): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  const clone: Record<string, unknown> = { ...value };
  if (rest.length === 0) {
    delete clone[head];
    return clone;
  }
  const child = clone[head];
  if (Array.isArray(child)) {
    clone[head] = child.map((entry, index) =>
      index === Number(rest[0]) && rest.length > 1
        ? without(entry as Record<string, unknown>, rest.slice(1))
        : entry,
    );
    return clone;
  }
  clone[head] = without(child as Record<string, unknown>, rest);
  return clone;
}

function fieldOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("解析本应抛错，却通过了");
}

describe("快照解析", () => {
  it("合法快照通过，字段原样保留", () => {
    const parsed = parseSnapshot(snapshot());
    expect(parsed.turns).toHaveLength(1);
    expect(parsed.turns[0]?.items[0]?.tokens.input).toBe(5);
    expect(parsed.stats.calls).toBe(1);
    expect(parsed.measurement).toBe("estimate");
  });

  it("多出来的未知字段不影响解析", () => {
    expect(parseSnapshot(snapshot({ futureField: 1 })).turnCount).toBe(1);
  });

  it("缺 turns 被拒，错误带字段名", () => {
    expect(fieldOf(() => parseSnapshot(without(snapshot(), ["turns"])))).toContain("turns");
  });

  it("缺 stats.calls 被拒，错误带字段名", () => {
    expect(fieldOf(() => parseSnapshot(without(snapshot(), ["stats", "calls"])))).toContain(
      "stats.calls",
    );
  });

  it("缺条目的 tokens.input 被拒，错误带字段名", () => {
    const broken = snapshot();
    broken.turns = [
      {
        turn: 1,
        note: "",
        openTokens: 0,
        grewTokens: 0,
        closeTokens: 0,
        items: [item({ tokens: {} })],
      },
    ];
    expect(fieldOf(() => parseSnapshot(broken))).toContain("tokens.input");
  });

  it("字段类型不对同样被拒", () => {
    expect(fieldOf(() => parseSnapshot(snapshot({ turnCount: "1" })))).toContain("turnCount");
    expect(fieldOf(() => parseSnapshot(snapshot({ measurement: "guess" })))).toContain(
      "measurement",
    );
  });

  it("非对象被拒", () => {
    expect(fieldOf(() => parseSnapshot(null))).toContain("snapshot");
    expect(fieldOf(() => parseSnapshot("nope"))).toContain("snapshot");
  });

  it("子调用递归校验：深层缺 tokens 也被拒", () => {
    const nested = item({ children: [item({ id: "i2", tokens: {} })] });
    const broken = snapshot();
    broken.turns = [
      {
        turn: 1,
        note: "",
        openTokens: 0,
        grewTokens: 0,
        closeTokens: 0,
        items: [nested],
      },
    ];
    expect(fieldOf(() => parseSnapshot(broken))).toContain("tokens.input");
  });
});

describe("详情解析", () => {
  it("合法详情通过", () => {
    const parsed = parseDetail({
      kind: "call",
      label: "read src/a.ts",
      result: "第一行",
      resultRaw: '[{"type":"text"}]',
      raw: "{}",
      tokens: { input: 12 },
    });
    expect(parsed.label).toBe("read src/a.ts");
    expect(parsed.tokens.input).toBe(12);
  });

  it("不要求 output 与 decision（两者即将从契约里删掉）", () => {
    expect(parseDetail({ kind: "user", label: "你好", tokens: { input: 3 } }).tokens.input).toBe(3);
  });

  it("缺 tokens.input 被拒，错误带字段名", () => {
    expect(fieldOf(() => parseDetail({ kind: "user", label: "你好", tokens: {} }))).toContain(
      "tokens.input",
    );
  });

  it("缺 label 被拒", () => {
    expect(fieldOf(() => parseDetail({ kind: "user", tokens: { input: 1 } }))).toContain("label");
  });

  it("可选文本字段类型不对被拒", () => {
    expect(fieldOf(() => parseDetail({ kind: "user", label: "x", result: 3, tokens: { input: 1 } })))
      .toContain("result");
  });
});
