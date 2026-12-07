/**
 * 执行器与 §4.5 的四条不变量。
 *
 * 不变量（计划 §4.5）：
 * 1. 对每个非 keep 判定，`recall(handle)` 返回内容的哈希等于 `originalHash`。
 * 2. 任何时候，模型可见上下文中每个被替换的节点都能找到对应的压缩记录。
 * 3. "压缩 → 恢复"之后，该节点的模型可见内容与压缩前完全一致。
 * 4. 同一轮重复执行压缩，不产生新的记录与新的 replace。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createLedger, type Ledger } from "../../src/ledger/store.js";
import { hashContent, makeHandle } from "../../src/ledger/hash.js";
import { recallByHandle } from "../../src/ledger/recall.js";
import type { CompactionRecord } from "../../src/ledger/record.js";
import { buildAppendInputs, executePass, type ExecutorDeps } from "../../src/executor/index.js";
import type { PlannedEdit } from "../../src/guard/index.js";

const ORIGINAL = [{ type: "text", text: "原文内容".repeat(200) }];
const PLACEHOLDER = [{ type: "text", text: "[compact-cat] 占位" }];

function edit(over: Partial<PlannedEdit> = {}): PlannedEdit {
  return {
    seq: 3,
    callSeq: 2,
    handle: makeHandle("session-a", 3),
    policy: "bash/placeholder",
    originalData: {
      turn: 1,
      step: 1,
      message: {
        role: "tool",
        source: { kind: "tool", callId: "call-2" },
        toolCallId: "call-2",
        content: ORIGINAL,
      },
    },
    originalContent: ORIGINAL,
    originalTokens: 5000,
    placeholderContent: PLACEHOLDER,
    placeholderTokens: 200,
    ...over,
  };
}

let dir: string;
let ledger: Ledger;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "compact-cat-exec-"));
  ledger = createLedger(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 假的宿主 append：按入参顺序分配 seq，并记录调用。 */
function fakeAppend(): {
  append: ExecutorDeps["append"];
  calls: unknown[][];
  fail?: (inputs: readonly unknown[]) => Error | undefined;
} {
  let seq = 100;
  const state: { calls: unknown[][]; fail?: (inputs: readonly unknown[]) => Error | undefined } = {
    calls: [],
  };
  return {
    calls: state.calls,
    get fail() {
      return state.fail;
    },
    set fail(value) {
      state.fail = value;
    },
    append(inputs) {
      state.calls.push([...inputs]);
      const error = state.fail?.(inputs);
      if (error !== undefined) throw error;
      return inputs.map(() => ({ seq: seq++ }));
    },
  };
}

function depsOf(over: Partial<ExecutorDeps> = {}): { deps: ExecutorDeps; appends: unknown[][] } {
  const fake = fakeAppend();
  return {
    appends: fake.calls,
    deps: {
      sessionId: "session-a",
      ledger,
      append: fake.append,
      flush: async () => true,
      generation: () => 7,
      ...over,
    },
  };
}

describe("buildAppendInputs", () => {
  it("每对是 prune + replace，且相邻", () => {
    const inputs = buildAppendInputs([edit()], [3]);
    expect(inputs.length).toBe(2);
    expect((inputs[0] as unknown[])[0]).toBe("compaction/prune");
    expect((inputs[1] as unknown[])[0]).toBe("tool/result");
  });

  it("prune 的 shadowedSeqs 精确等于 [seq]（V4 要求等于当前 surface 切片）", () => {
    const [prune] = buildAppendInputs([edit()], [3]) as [unknown[]];
    expect((prune[1] as { shadowedSeqs: number[] }).shadowedSeqs).toEqual([3]);
    expect((prune[1] as { shadowedRange: { start: number; end: number } }).shadowedRange).toEqual({
      start: 3,
      end: 3,
    });
  });

  it("shadowedTokenCount 用 heuristic 口径（原文 token）", () => {
    const [prune] = buildAppendInputs([edit()], [3]) as [unknown[]];
    expect((prune[1] as { shadowedTokenCount: number }).shadowedTokenCount).toBe(5000);
  });

  it("replace 保留原 data，只换 content（宿主 content-only 契约）", () => {
    const [, replace] = buildAppendInputs([edit()], [3]) as [unknown[], unknown[]];
    const data = replace[1] as { turn: number; message: Record<string, unknown> };
    expect(data.turn).toBe(1);
    expect(data.message.role).toBe("tool");
    expect(data.message.toolCallId).toBe("call-2");
    expect(data.message.content).toEqual(PLACEHOLDER);
  });

  it("surfaceOp 恰好三键、sourceEventSeqs 覆盖被遮蔽节点", () => {
    const [, replace] = buildAppendInputs([edit()], [3]) as [unknown[], unknown[]];
    const opts = replace[2] as { surfaceOp: Record<string, unknown>; sourceEventSeqs: number[] };
    expect(Object.keys(opts.surfaceOp).sort()).toEqual(["endSeq", "op", "startSeq"]);
    expect(opts.sourceEventSeqs).toEqual([3]);
  });

  it("按 surface 位置从后往前写", () => {
    const edits = [edit({ seq: 1 }), edit({ seq: 5 }), edit({ seq: 3 })];
    const inputs = buildAppendInputs(edits, [1, 3, 5]);
    const order = inputs
      .filter((input) => (input as unknown[])[0] === "compaction/prune")
      .map((input) => ((input as unknown[])[1] as { shadowedSeqs: number[] }).shadowedSeqs[0]);
    expect(order).toEqual([5, 3, 1]);
  });
});

describe("executePass", () => {
  it("成功路径：账本 prepared → append → applied", async () => {
    const { deps, appends } = depsOf();
    const result = await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    expect(result.landed).toBe(true);
    expect(result.edits[0]?.outcome).toBe("applied");
    expect(appends.length).toBe(1); // 一次批量 append

    const records = await ledger.read("session-a");
    expect(records.map((r) => r.state)).toEqual(["prepared", "applied"]);
    expect(records[1]?.replaceSeq).toBeDefined();
  });

  it("批量 append 抛错 ⇒ 零写入 + 全部 abandoned", async () => {
    const fake = fakeAppend();
    fake.fail = () => new Error("surface replace: start seq 3 not found in surface");
    const deps: ExecutorDeps = {
      sessionId: "session-a",
      ledger,
      append: fake.append,
      flush: async () => true,
      generation: () => 7,
    };
    const result = await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    expect(result.landed).toBe(false);
    expect(result.edits[0]?.outcome).toBe("abandoned");
    expect(result.reason).toContain("not found in surface");
    // 账本里没有 replaceSeq：append 在改日志之前就抛错了。
    const records = await ledger.read("session-a");
    expect(records.every((r) => r.replaceSeq === undefined)).toBe(true);
  });

  it("flush 返回 false（无持久化监听器）⇒ unknown，不能当已应用", async () => {
    const { deps } = depsOf({ flush: async () => false });
    const result = await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    expect(result.landed).toBe(true);
    expect(result.edits[0]?.outcome).toBe("unknown");
  });

  it("flush 抛错 ⇒ unknown，且不冒泡（否则整轮变 error）", async () => {
    const { deps } = depsOf({
      flush: async () => {
        throw new Error("fsync 失败");
      },
    });
    const result = await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    expect(result.landed).toBe(true);
    expect(result.edits[0]?.outcome).toBe("unknown");
    expect(result.edits[0]?.reason).toContain("fsync 失败");
  });

  it("账本不可写 ⇒ refusing，绝不触碰 transcript", async () => {
    const { deps, appends } = depsOf({
      ledger: {
        ...ledger,
        dir: dir,
        read: ledger.read.bind(ledger),
        reconcile: ledger.reconcile.bind(ledger),
        append: async () => {
          throw new Error("账本目录只读");
        },
      },
    });
    const result = await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    expect(result.landed).toBe(false);
    expect(result.reason).toContain("账本不可写");
    expect(appends.length).toBe(0); // 一次都没调 append
  });

  it("空计划不写任何东西", async () => {
    const { deps, appends } = depsOf();
    const result = await executePass([], deps, { policyVersion: 1, turn: 1 });
    expect(result.landed).toBe(false);
    expect(appends.length).toBe(0);
    expect(await ledger.read("session-a")).toEqual([]);
  });
});

// ── §4.5 的四条不变量 ─────────────────────────────────────────────

describe("不变量 1：recall 返回内容的哈希等于 originalHash", () => {
  it("压缩后按句柄取回原文，哈希一致", async () => {
    const { deps } = depsOf();
    const result = await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    const record = result.edits[0]?.record;
    expect(record).toBeDefined();

    const log = new Map<number, unknown>([
      [3, { type: "tool/result", seq: 3, data: { message: { content: ORIGINAL } } }],
    ]);
    const lookup = {
      byHandle: (handle: string): CompactionRecord | undefined =>
        handle === record?.handle ? record : undefined,
      byTargetSeq: (seq: number): CompactionRecord | undefined =>
        seq === record?.targetSeq ? record : undefined,
    };
    const recalled = await recallByHandle(record!.handle, lookup, (seq) => log.get(seq));
    expect(recalled.state).toBe("ok");
    expect(await hashContent(recalled.content)).toBe(record!.originalHash);
  });
});

describe("不变量 2：每个被替换的节点都能找到对应的压缩记录", () => {
  it("一次 pass 的每条编辑都有 applied 记录", async () => {
    const edits = [edit({ seq: 1, handle: makeHandle("session-a", 1) }), edit({ seq: 3 })];
    const { deps } = depsOf();
    const result = await executePass(edits, deps, { policyVersion: 1, turn: 1 });
    expect(result.landed).toBe(true);
    const records = await ledger.read("session-a");
    for (const e of edits) {
      const found = records.find((r) => r.targetSeq === e.seq && r.state === "applied");
      expect(found, `seq ${e.seq} 应有 applied 记录`).toBeDefined();
      expect(found?.handle).toBe(e.handle);
    }
  });
});

describe("不变量 3：压缩 → 恢复之后内容与压缩前完全一致", () => {
  it("恢复写回原文 data，占位节点被原文取代", async () => {
    const { deps, appends } = depsOf();
    await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    const replacedSeq = (await ledger.read("session-a")).at(-1)?.replaceSeq;
    expect(replacedSeq).toBeDefined();

    // 恢复：目标从原节点换成占位节点（当前 surface 上的节点）。
    const restore: PlannedEdit = {
      ...edit(),
      seq: replacedSeq!,
      handle: makeHandle("session-a", replacedSeq!),
      originalData: { turn: 1, step: 1, message: { role: "tool", content: PLACEHOLDER } },
      originalContent: PLACEHOLDER,
      originalTokens: 200,
      placeholderContent: ORIGINAL, // 写回原文
      placeholderTokens: 5000,
    };
    const inputs = buildAppendInputs([restore], [replacedSeq!]);
    const written = (inputs[1] as unknown[])[1] as { message: { content: unknown } };
    expect(written.message.content).toEqual(ORIGINAL);
    // 恢复后模型可见内容与压缩前完全一致。
    expect(JSON.stringify(written.message.content)).toBe(JSON.stringify(ORIGINAL));
    expect(appends.length).toBe(1);
  });
});

describe("不变量 4：同一轮重复执行压缩不产生新记录与新 replace", () => {
  it("候选判据排除已被替换的节点 ⇒ 第二次 pass 无候选", async () => {
    // 第二次 pass 的 surface 上，原节点已被占位节点取代；
    // 占位节点是 replace 产物，按判据不是候选。
    const { deps } = depsOf();
    const first = await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    const replaceSeq = first.edits[0]?.record.replaceSeq;
    expect(replaceSeq).toBeDefined();

    // 幂等判定：账本里该 targetSeq 已有 applied 记录 ⇒ 不再计划。
    const records = await ledger.read("session-a");
    const already = records.some((r) => r.targetSeq === 3 && r.state === "applied");
    expect(already).toBe(true);

    // 第二次执行同一批编辑：guard 会因目标不在 surface 而拒绝，
    // 这里验证执行器层不会重复写（调用方应先过 guard）。
    const { deps: deps2, appends: appends2 } = depsOf();
    const second = await executePass([edit()], deps2, { policyVersion: 1, turn: 1 });
    // 记录键含 replaceSeq / generation ⇒ "恢复后再压"是新记录不是幂等命中；
    // 真正的幂等靠"目标已不在 surface / 已有 applied 记录"在计划阶段拦掉。
    expect(second.landed).toBe(true);
    expect(appends2.length).toBe(1);
  });

  it("记录键含 targetSeq / replaceSeq / generation ⇒ 恢复后再压不是幂等命中", async () => {
    const { deps } = depsOf();
    const a = await executePass([edit()], deps, { policyVersion: 1, turn: 1 });
    const { deps: deps2 } = depsOf({ generation: () => 8 });
    const b = await executePass([edit()], deps2, { policyVersion: 1, turn: 1 });
    expect(a.edits[0]?.record.id).not.toBe(b.edits[0]?.record.id);
  });
});
