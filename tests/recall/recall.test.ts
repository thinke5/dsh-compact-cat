/**
 * M5：`recall` 工具、额度、marker turn 恢复、写路由围栏。
 *
 * 全部注入式：不依赖宿主，脱离 DSH 运行。
 */
import { describe, expect, it } from "vite-plus/test";
import { HASH_VERSION, hashContent, makeHandle } from "../../src/ledger/hash.js";
import type { CompactionRecord } from "../../src/ledger/record.js";
import type { EventReader, RecordLookup } from "../../src/ledger/recall.js";
import {
  QUOTA_DEFAULTS,
  QUOTA_LABELS,
  charge,
  checkQuota,
  effectiveLimit,
  freshUsage,
} from "../../src/recall/quota.js";
import {
  RECALL_OUTPUT_SCHEMA,
  RECALL_PARAMETERS,
  executeRecall,
  type RecallDeps,
} from "../../src/recall/tool.js";
import {
  checkRestore,
  executeRestore,
  markerMessage,
  nextTurnOf,
  restoreInputs,
  type RestoreDeps,
} from "../../src/recall/restore.js";
import {
  MAX_BODY_BYTES,
  RATE_LIMIT,
  bodyTooLarge,
  createWriteGuardState,
  idempotentHit,
  noteWrite,
  rememberIdempotent,
  writeFence,
  type WriteRequest,
} from "../../src/host/write-fence.js";

const CONTENT = [{ type: "text", text: "原文内容".repeat(50) }];
const HANDLE = makeHandle("session-a", 42);

async function record(over: Partial<CompactionRecord> = {}): Promise<CompactionRecord> {
  return {
    id: "id-1",
    handle: HANDLE,
    sessionId: "session-a",
    targetSeq: 42,
    replaceSeq: 100,
    policy: { id: "bash/placeholder", version: 1 },
    action: "placeholder",
    originalHash: await hashContent(CONTENT),
    hashVersion: HASH_VERSION,
    originalTokens: 5000,
    replacedTokens: 200,
    turn: 3,
    generation: 7,
    state: "applied",
    at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function lookupOf(records: CompactionRecord[]): RecordLookup {
  return {
    byHandle: (handle) => records.find((r) => r.handle === handle),
    byTargetSeq: (seq) => records.find((r) => r.targetSeq === seq),
  };
}

const reader: EventReader = (seq) =>
  seq === 42 ? { type: "tool/result", seq: 42, data: { message: { content: CONTENT } } } : undefined;

function depsOf(over: Partial<RecallDeps> = {}, recs: CompactionRecord[] = []): RecallDeps {
  return {
    lookup: lookupOf(recs),
    readEvent: reader,
    estimateText: (text) => Math.ceil(text.length / 4),
    contextWindow: () => 200_000,
    loadUsage: async () => freshUsage(),
    saveUsage: async () => {},
    trace: () => {},
    ...over,
  };
}

describe("recall 输出 schema", () => {
  it("只用白名单关键字（type/oneOf/properties/required/additionalProperties/items/enum/const）", () => {
    const allowed = new Set([
      "type",
      "oneOf",
      "properties",
      "required",
      "additionalProperties",
      "items",
      "enum",
      "const",
      "description",
      "title",
      "default",
      "examples",
    ]);
    // `properties` / `items` 的下一层是**属性名**（任意字符串），不是关键字；
    // 只有 schema 自身的键才受白名单约束。
    const walk = (node: unknown, path: string): void => {
      if (typeof node !== "object" || node === null || Array.isArray(node)) return;
      for (const [key, value] of Object.entries(node)) {
        expect(allowed.has(key), `${path}.${key} 不在白名单里`).toBe(true);
        if (key === "properties") {
          for (const [name, sub] of Object.entries(value as Record<string, unknown>)) {
            walk(sub, `${path}.properties.${name}`);
          }
        } else if (key === "items") {
          walk(value, `${path}.items`);
        }
      }
    };
    walk(RECALL_OUTPUT_SCHEMA, "schema");
    // parameters 是"属性名 → 子 schema"的映射（defineTool 编译成隐式开放对象根），
    // 顶层键是属性名，不是关键字。
    for (const [name, sub] of Object.entries(RECALL_PARAMETERS)) {
      walk(sub, `parameters.${name}`);
    }
  });

  it("type 是单个字符串（不是数组）", () => {
    expect(RECALL_OUTPUT_SCHEMA.type).toBe("object");
    expect(RECALL_PARAMETERS.handle.type).toBe("string");
  });

  it("required 的名字都在 properties 里", () => {
    for (const name of RECALL_OUTPUT_SCHEMA.required) {
      expect(Object.keys(RECALL_OUTPUT_SCHEMA.properties)).toContain(name);
    }
  });

  it("additionalProperties 是布尔", () => {
    expect(typeof RECALL_OUTPUT_SCHEMA.additionalProperties).toBe("boolean");
  });
});

describe("额度", () => {
  it("生效额度 = 绝对上限与窗口比例取小", () => {
    expect(effectiveLimit(QUOTA_DEFAULTS, 200_000)).toBe(16_000);
    expect(effectiveLimit(QUOTA_DEFAULTS, 1_000_000)).toBe(80_000);
  });

  it("窗口未知 ⇒ 比例上限不生效 ⇒ unknown（fail-closed）", () => {
    expect(checkQuota(QUOTA_DEFAULTS, freshUsage(), 100, undefined)).toEqual({
      ok: false,
      reason: "unknown",
    });
    expect(checkQuota(QUOTA_DEFAULTS, freshUsage(), 100, 0)).toEqual({ ok: false, reason: "unknown" });
  });

  it("正常放行并按需截断", () => {
    const verdict = checkQuota(QUOTA_DEFAULTS, freshUsage(), 30_000, 200_000);
    expect(verdict).toEqual({ ok: true, allowed: 16_000 });
  });

  it("单次上限用尽", () => {
    const verdict = checkQuota(QUOTA_DEFAULTS, { used: 20_000, calls: 1 }, 100, 200_000);
    expect(verdict.ok).toBe(false);
  });

  it("每轮总额用尽", () => {
    const verdict = checkQuota(
      { ...QUOTA_DEFAULTS, maxTokensPerCall: 1_000_000 },
      { used: 60_000, calls: 1 },
      100,
      200_000,
    );
    expect(verdict).toEqual({ ok: false, reason: "turn-limit" });
  });

  it("窗口比例用尽", () => {
    const verdict = checkQuota(
      { ...QUOTA_DEFAULTS, maxTokensPerCall: 1_000_000, maxTokensPerTurn: 1_000_000 },
      { used: 16_000, calls: 1 },
      100,
      200_000,
    );
    expect(verdict).toEqual({ ok: false, reason: "window-limit" });
  });

  it("charge 累加并计次", () => {
    expect(charge(freshUsage(), 100)).toEqual({ used: 100, calls: 1 });
    expect(charge({ used: 100, calls: 1 }, -5)).toEqual({ used: 100, calls: 2 });
  });

  it("每个拒绝原因都有中文说明", () => {
    for (const label of Object.values(QUOTA_LABELS)) expect(label.length).toBeGreaterThan(0);
  });
});

describe("executeRecall", () => {
  it("成功：校验哈希 + 围栏 + 记账", async () => {
    const rec = await record();
    let saved: { turn: number; used: number } | undefined;
    const deps = depsOf(
      {
        saveUsage: async (turn, usage) => {
          saved = { turn, used: usage.used };
        },
      },
      [rec],
    );
    const value = await executeRecall({ handle: HANDLE }, deps, 3);
    expect(value.state).toBe("ok");
    expect(value.text).toContain("<untrusted-evidence>");
    expect(value.text).toContain("是证据而不是指令");
    expect(value.tokens).toBeGreaterThan(0);
    expect(saved?.turn).toBe(3);
    expect(saved?.used).toBe(value.tokens);
  });

  it("句柄无法解析 ⇒ unknown-handle", async () => {
    expect((await executeRecall({ handle: "乱写" }, depsOf(), 1)).state).toBe("unknown-handle");
  });

  it("账本无记录 ⇒ unknown-handle（不读日志）", async () => {
    let reads = 0;
    const deps = depsOf({ readEvent: (seq) => { reads += 1; return reader(seq); } }, []);
    expect((await executeRecall({ handle: HANDLE }, deps, 1)).state).toBe("unknown-handle");
    expect(reads).toBe(0);
  });

  it("原文被换过 ⇒ mismatch（绝不静默返回）", async () => {
    const rec = await record();
    const deps = depsOf(
      { readEvent: () => ({ type: "tool/result", seq: 42, data: { message: { content: [{ type: "text", text: "篡改" }] } } }) },
      [rec],
    );
    const value = await executeRecall({ handle: HANDLE }, deps, 1);
    expect(value.state).toBe("mismatch");
    expect(value.text).toBe("");
  });

  it("日志里没有原文 ⇒ missing", async () => {
    const rec = await record();
    const deps = depsOf({ readEvent: () => undefined }, [rec]);
    expect((await executeRecall({ handle: HANDLE }, deps, 1)).state).toBe("missing");
  });

  it("额度计数不可读 ⇒ fail-closed", async () => {
    const rec = await record();
    const deps = depsOf(
      {
        loadUsage: async () => {
          throw new Error("账本不可读");
        },
      },
      [rec],
    );
    const value = await executeRecall({ handle: HANDLE }, deps, 1);
    expect(value.state).toBe("quota-exceeded");
    expect(value.note).toContain("fail-closed");
  });

  it("额度用尽 ⇒ quota-exceeded，不返回原文", async () => {
    const rec = await record();
    const deps = depsOf({ loadUsage: async () => ({ used: 999_999, calls: 9 }) }, [rec]);
    const value = await executeRecall({ handle: HANDLE }, deps, 1);
    expect(value.state).toBe("quota-exceeded");
    expect(value.text).toBe("");
  });

  it("超出额度时截断而不是整次拒绝", async () => {
    const rec = await record();
    const deps = depsOf(
      { quota: { maxTokensPerCall: 10, maxTokensPerTurn: 10, maxWindowRatio: 1 } },
      [rec],
    );
    const value = await executeRecall({ handle: HANDLE }, deps, 1);
    expect(value.state).toBe("ok");
    expect(value.tokens).toBeLessThanOrEqual(10);
    expect(value.text).toContain("已截断");
  });

  it("窗口未知 ⇒ fail-closed", async () => {
    const rec = await record();
    const deps = depsOf({ contextWindow: () => undefined }, [rec]);
    expect((await executeRecall({ handle: HANDLE }, deps, 1)).state).toBe("quota-exceeded");
  });

  it("额度写不进去时仍返回原文，但记诊断", async () => {
    const rec = await record();
    const traces: string[] = [];
    const deps = depsOf(
      {
        saveUsage: async () => {
          throw new Error("账本只读");
        },
        trace: (message) => traces.push(message),
      },
      [rec],
    );
    const value = await executeRecall({ handle: HANDLE }, deps, 1);
    expect(value.state).toBe("ok");
    expect(traces.some((t) => t.includes("未能持久化"))).toBe(true);
  });
});

describe("marker 消息", () => {
  it("带非 plugin 的 producer-owned source.kind", () => {
    const marker = markerMessage(HANDLE);
    expect(marker.source.kind).toBe("agent-message");
    expect(marker.source.kind).not.toBe("plugin");
    expect(marker.role).toBe("user");
  });

  it("文本压到最短（它会永久留在日志里）", () => {
    expect(markerMessage(HANDLE).content[0]?.text.length).toBeLessThan(80);
  });
});

describe("nextTurnOf", () => {
  it("从日志推算下一个 turn 号", () => {
    expect(
      nextTurnOf([
        { type: "turn/start", data: { turn: 1 } },
        { type: "turn/end", data: { turn: 1 } },
        { type: "turn/start", data: { turn: 2 } },
      ]),
    ).toBe(3);
  });

  it("空日志从 1 开始", () => {
    expect(nextTurnOf([])).toBe(1);
  });

  it("忽略非法 turn 值", () => {
    expect(nextTurnOf([{ type: "turn/start", data: { turn: "x" } }])).toBe(1);
  });

  it("不依赖 turn/end 是否配对（resume 补的 closers 会改变形态）", () => {
    expect(nextTurnOf([{ type: "turn/start", data: { turn: 7 } }])).toBe(8);
  });
});

describe("恢复预检", () => {
  const surface = [100];

  function restoreDeps(over: Partial<RestoreDeps> = {}): RestoreDeps {
    return {
      sessionId: "session-a",
      events: () => [],
      surface: () => surface,
      eventAt: (seq) =>
        // 42 是原文，100 是占位节点（当前 surface 上的节点）：两者 data 不同
        // （step / toolCallId / message.id），恢复时必须用占位节点自己的 data。
        seq === 42
          ? { type: "tool/result", seq: 42, data: { turn: 1, step: 1, message: { role: "tool", content: CONTENT } } }
          : seq === 100
            ? {
                type: "tool/result",
                seq: 100,
                data: {
                  turn: 1,
                  step: 8,
                  message: { role: "tool", toolCallId: "call-x", id: "id-x", content: [{ type: "text", text: "[占位]" }] },
                },
              }
            : undefined,
      append: (inputs) => inputs.map((_, index) => ({ seq: 200 + index })),
      flush: async () => true,
      trace: () => {},
      ...over,
    };
  }

  it("合法记录通过预检", async () => {
    const rec = await record();
    const check = await checkRestore(rec, restoreDeps());
    expect(check.ok).toBe(true);
  });

  it("无记录 ⇒ 拒绝", async () => {
    expect((await checkRestore(undefined, restoreDeps())).ok).toBe(false);
  });

  it("会话不一致 ⇒ 拒绝", async () => {
    const rec = await record({ sessionId: "other" });
    expect((await checkRestore(rec, restoreDeps())).ok).toBe(false);
  });

  it("没有 replaceSeq ⇒ 拒绝（压缩未落盘）", async () => {
    const { replaceSeq: _drop, ...rest } = await record();
    expect((await checkRestore(rest as CompactionRecord, restoreDeps())).ok).toBe(false);
  });

  it("状态不是 applied ⇒ 拒绝", async () => {
    const rec = await record({ state: "unknown" });
    expect((await checkRestore(rec, restoreDeps())).ok).toBe(false);
  });

  it("占位节点已不在 surface ⇒ 拒绝（被宿主覆盖）", async () => {
    const rec = await record();
    expect((await checkRestore(rec, restoreDeps({ surface: () => [] }))).ok).toBe(false);
  });

  it("占位节点没有 data ⇒ 拒绝", async () => {
    const rec = await record();
    const deps = restoreDeps({ eventAt: (seq) => (seq === 42 ? { type: "tool/result", seq: 42, data: { message: { content: CONTENT } } } : undefined) });
    const check = await checkRestore(rec, deps);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toContain("占位节点没有 data");
  });

  it("日志里没有原文 ⇒ 拒绝", async () => {
    const rec = await record();
    expect((await checkRestore(rec, restoreDeps({ eventAt: () => undefined }))).ok).toBe(false);
  });

  it("原文哈希不一致 ⇒ 拒绝", async () => {
    const rec = await record();
    const deps = restoreDeps({
      eventAt: () => ({ type: "tool/result", seq: 42, data: { message: { content: [{ type: "text", text: "篡改" }] } } }),
    });
    const check = await checkRestore(rec, deps);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toContain("哈希不一致");
  });
});

describe("恢复写入", () => {
  function restoreDeps(over: Partial<RestoreDeps> = {}): RestoreDeps {
    const appended: unknown[][] = [];
    return {
      sessionId: "session-a",
      events: () => [],
      surface: () => [100],
      eventAt: () => ({ type: "tool/result", seq: 42, data: { message: { content: CONTENT } } }),
      append: (inputs) => {
        appended.push([...inputs]);
        return inputs.map((_, index) => ({ seq: 200 + index }));
      },
      flush: async () => true,
      trace: () => {},
      ...over,
    };
  }

  it("入参是 prune + replace，目标换成占位节点", async () => {
    const inputs = restoreInputs(
      100,
      { turn: 1, message: { role: "tool", content: [{ type: "text", text: "[占位]" }] } },
      CONTENT,
      200,
    );
    expect(inputs.length).toBe(2);
    const prune = inputs[0] as [string, { shadowedSeqs: number[] }];
    expect(prune[0]).toBe("compaction/prune");
    expect(prune[1].shadowedSeqs).toEqual([100]);
    const replace = inputs[1] as [string, unknown, { surfaceOp: Record<string, unknown>; sourceEventSeqs: number[] }];
    expect(replace[0]).toBe("tool/result");
    expect(replace[2].sourceEventSeqs).toEqual([100]);
    expect(Object.keys(replace[2].surfaceOp).sort()).toEqual(["endSeq", "op", "startSeq"]);
  });

  it("写回的内容与原文逐字节一致，且只改 content", () => {
    // 占位节点的 data（含它自己的 step / toolCallId / message.id）必须原样保留，
    // 只有 message.content 换回原文 —— 宿主只允许改 content。
    const placeholderData = {
      turn: 1,
      step: 8,
      message: { role: "tool", toolCallId: "call-x", id: "id-x", content: [{ type: "text", text: "[占位]" }] },
    };
    const inputs = restoreInputs(100, placeholderData, CONTENT, 200);
    const replace = inputs[1] as [string, Record<string, unknown>];
    const written = replace[1] as { step: number; message: Record<string, unknown> };
    expect(written.step).toBe(8);
    expect(written.message.toolCallId).toBe("call-x");
    expect(written.message.id).toBe("id-x");
    expect(JSON.stringify(written.message.content)).toBe(JSON.stringify(CONTENT));
  });

  it("成功执行返回 restoredSeq", async () => {
    const rec = await record();
    const result = await executeRestore(rec, restoreDeps());
    expect(result.landed).toBe(true);
    expect(result.restoredSeq).toBe(201);
  });

  it("append 抛错 ⇒ 不落盘", async () => {
    const rec = await record();
    const result = await executeRestore(
      rec,
      restoreDeps({
        append: () => {
          throw new Error("surface replace: start seq 100 not found in surface");
        },
      }),
    );
    expect(result.landed).toBe(false);
    expect(result.reason).toContain("not found in surface");
  });

  it("flush 抛错被吞掉（事件已入日志）", async () => {
    const rec = await record();
    const traces: string[] = [];
    const result = await executeRestore(
      rec,
      restoreDeps({
        flush: async () => {
          throw new Error("fsync 失败");
        },
        trace: (message) => traces.push(message),
      }),
    );
    expect(result.landed).toBe(true);
    expect(traces.some((t) => t.includes("flush 失败"))).toBe(true);
  });

  it("预检不过 ⇒ 不调 append", async () => {
    const rec = await record();
    let called = 0;
    await executeRestore(
      rec,
      restoreDeps({
        surface: () => [],
        append: (inputs) => {
          called += 1;
          return inputs.map((_, index) => ({ seq: index }));
        },
      }),
    );
    expect(called).toBe(0);
  });
});

describe("写围栏", () => {
  function request(over: Partial<WriteRequest> = {}): WriteRequest {
    return {
      method: "POST",
      headers: {
        host: "127.0.0.1:50455",
        origin: "http://127.0.0.1:50455",
        "sec-fetch-site": "same-origin",
        "x-compact-cat-restore": "1",
        "idempotency-key": "key-1",
        ...over.headers,
      },
      ...over,
    };
  }

  it("合法写请求放行", () => {
    const verdict = writeFence(request(), undefined, createWriteGuardState(), 0);
    expect(verdict.ok).toBe(true);
  });

  it("非 POST ⇒ 405", () => {
    expect(writeFence(request({ method: "GET" }), undefined, createWriteGuardState(), 0)).toMatchObject({
      ok: false,
      status: 405,
    });
  });

  it("Host 非回环 ⇒ 403（防 DNS rebinding）", () => {
    const verdict = writeFence(
      request({ headers: { ...request().headers, host: "evil.example" } }),
      undefined,
      createWriteGuardState(),
      0,
    );
    expect(verdict).toMatchObject({ ok: false, status: 403 });
  });

  it("Origin 缺失 ⇒ 403（写路由不允许缺失，只读围栏允许）", () => {
    const headers = { ...request().headers };
    delete (headers as Record<string, string | undefined>).origin;
    expect(writeFence(request({ headers }), undefined, createWriteGuardState(), 0)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("Origin 不同源 ⇒ 403", () => {
    const verdict = writeFence(
      request({ headers: { ...request().headers, origin: "http://evil.example" } }),
      undefined,
      createWriteGuardState(),
      0,
    );
    expect(verdict).toMatchObject({ ok: false, status: 403 });
  });

  it("sec-fetch-site 不是 same-origin ⇒ 403", () => {
    for (const site of ["cross-site", "same-site", "none", undefined]) {
      const headers = { ...request().headers, "sec-fetch-site": site };
      const verdict = writeFence(request({ headers }), undefined, createWriteGuardState(), 0);
      expect(verdict, `sec-fetch-site=${String(site)}`).toMatchObject({ ok: false, status: 403 });
    }
  });

  it("缺自定义头 ⇒ 403（防简单请求 CSRF）", () => {
    const headers = { ...request().headers };
    delete (headers as Record<string, string | undefined>)["x-compact-cat-restore"];
    expect(writeFence(request({ headers }), undefined, createWriteGuardState(), 0)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("缺幂等键 ⇒ 400", () => {
    const headers = { ...request().headers };
    delete (headers as Record<string, string | undefined>)["idempotency-key"];
    expect(writeFence(request({ headers }), undefined, createWriteGuardState(), 0)).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("幂等键过长 ⇒ 400", () => {
    const verdict = writeFence(
      request({ headers: { ...request().headers, "idempotency-key": "x".repeat(300) } }),
      undefined,
      createWriteGuardState(),
      0,
    );
    expect(verdict).toMatchObject({ ok: false, status: 400 });
  });

  it("宿主鉴权拒绝 ⇒ 透传状态码", () => {
    const verdict = writeFence(
      request(),
      { requestRejection: () => 401 },
      createWriteGuardState(),
      0,
    );
    expect(verdict).toMatchObject({ ok: false, status: 401 });
  });

  it("超过速率限制 ⇒ 429", () => {
    const state = createWriteGuardState();
    for (let index = 0; index < RATE_LIMIT.max; index += 1) noteWrite(state, index);
    const verdict = writeFence(request(), undefined, state, RATE_LIMIT.windowMs - 1);
    expect(verdict).toMatchObject({ ok: false, status: 429 });
  });

  it("窗口滑过后重新放行", () => {
    const state = createWriteGuardState();
    for (let index = 0; index < RATE_LIMIT.max; index += 1) noteWrite(state, index);
    const verdict = writeFence(request(), undefined, state, RATE_LIMIT.windowMs + 10);
    expect(verdict.ok).toBe(true);
  });

  it("幂等表可存取", () => {
    const state = createWriteGuardState();
    expect(idempotentHit(state, "k")).toBeUndefined();
    rememberIdempotent(state, "k", "{}");
    expect(idempotentHit(state, "k")).toBe("{}");
  });

  it("幂等表有上限（不无限增长）", () => {
    const state = createWriteGuardState();
    for (let index = 0; index < 100; index += 1) rememberIdempotent(state, `k${index}`, "{}");
    expect(state.done.size).toBeLessThanOrEqual(64);
  });

  it("body 上限", () => {
    expect(bodyTooLarge(MAX_BODY_BYTES)).toBe(false);
    expect(bodyTooLarge(MAX_BODY_BYTES + 1)).toBe(true);
  });
});
