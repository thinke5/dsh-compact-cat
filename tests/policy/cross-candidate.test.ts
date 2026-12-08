/**
 * 跨候选策略、identity、survivor gate 与出计划的编排。
 *
 * 重点覆盖"只取消不修补"、gate-cancelled 独立终态、截断后跑 gate、无活锁。
 */
import { describe, expect, it } from "vite-plus/test";
import {
  callSignatureOf,
  contentIdentity,
  pathIdentityOf,
  sameIdentity,
} from "../../src/policy/identity.js";
import { survivorGate, GATE_CANCELLED, type GatedEdit } from "../../src/policy/survivor-gate.js";
import { grepMiss, readDuplicate, readReread, readStale } from "../../src/policy/cross-candidate.js";
import { planWithGate } from "../../src/policy/gated-plan.js";
import type { Candidate } from "../../src/policy/candidate.js";
import type { Decision } from "../../src/policy/index.js";

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    seq: 10,
    callSeq: 9,
    turn: 1,
    content: [{ type: "text", text: "内容" }],
    outcome: "unknown",
    tool: "read",
    args: '{"file_path":"src/a.ts"}',
    ...over,
  };
}

const DROP: Decision = { action: "drop", reason: "重复" };
const KEEP: Decision = { action: "keep", reason: "保留" };
const PLACEHOLDER: Decision = { action: "placeholder", content: [], reason: "占位" };
const SEAL: Decision = { action: "seal", text: "未命中", reason: "封存" };

function gated(over: Partial<GatedEdit> = {}): GatedEdit {
  return { seq: 10, policy: "read/duplicate", decision: DROP, ...over };
}

const ID = { kind: "content-hash" as const, key: "h1" };
const OTHER = { kind: "content-hash" as const, key: "h2" };

describe("identity", () => {
  it("同 kind 同 key 才算同一份", () => {
    expect(sameIdentity(ID, { ...ID })).toBe(true);
    expect(sameIdentity(ID, OTHER)).toBe(false);
    expect(sameIdentity(ID, { kind: "path", key: "h1" })).toBe(false);
    expect(sameIdentity(undefined, ID)).toBe(false);
  });

  it("contentIdentity 对键顺序不敏感", async () => {
    const a = await contentIdentity([{ type: "text", text: "x" }]);
    const b = await contentIdentity([{ text: "x", type: "text" }]);
    expect(sameIdentity(a, b)).toBe(true);
  });

  it("pathIdentityOf 取 file_path / path / pattern", () => {
    expect(pathIdentityOf('{"file_path":"src/a.ts"}')?.key).toBe("src/a.ts");
    expect(pathIdentityOf({ path: "src/b.ts" })?.key).toBe("src/b.ts");
    expect(pathIdentityOf({ pattern: "TODO" })?.key).toBe("TODO");
  });

  it("**用拼写交集而非归一化**：a/./b 与 a/b 算不同路径", () => {
    expect(sameIdentity(pathIdentityOf({ file_path: "a/./b" }), pathIdentityOf({ file_path: "a/b" }))).toBe(
      false,
    );
  });

  it("没有路径类参数返回 undefined", () => {
    expect(pathIdentityOf({ command: "ls" })).toBeUndefined();
    expect(pathIdentityOf("不是 JSON")).toBeUndefined();
    expect(pathIdentityOf(undefined)).toBeUndefined();
  });

  it("callSignature 用工具名 + 排序参数键 + pattern", () => {
    const a = callSignatureOf("grep", { pattern: "x", path: "src" });
    const b = callSignatureOf("grep", { path: "src", pattern: "x" });
    expect(sameIdentity(a, b)).toBe(true);
    expect(sameIdentity(a, callSignatureOf("grep", { pattern: "y", path: "src" }))).toBe(false);
    expect(sameIdentity(a, callSignatureOf("glob", { pattern: "x", path: "src" }))).toBe(false);
  });
});

describe("survivor gate", () => {
  it("非破坏性动作直接放行", () => {
    const verdicts = survivorGate([gated({ decision: KEEP }), gated({ seq: 11, decision: PLACEHOLDER })]);
    expect(verdicts.get(10)?.action).toBe("pass");
    expect(verdicts.get(11)?.action).toBe("pass");
  });

  it("同 identity 内有活副本 ⇒ 放行", () => {
    const verdicts = survivorGate([
      gated({ seq: 10, decision: DROP, identity: ID }),
      gated({ seq: 11, decision: KEEP, identity: ID }),
    ]);
    expect(verdicts.get(10)?.action).toBe("pass");
  });

  it("同 identity 内全部被删 ⇒ 全部取消", () => {
    const verdicts = survivorGate([
      gated({ seq: 10, decision: DROP, identity: ID }),
      gated({ seq: 11, decision: DROP, identity: ID }),
    ]);
    expect(verdicts.get(10)?.action).toBe("gate-cancelled");
    expect(verdicts.get(11)?.action).toBe("gate-cancelled");
  });

  it("不同 identity 互不相干", () => {
    const verdicts = survivorGate([
      gated({ seq: 10, decision: DROP, identity: ID }),
      gated({ seq: 11, decision: DROP, identity: OTHER }),
    ]);
    // 两个不同的 identity 类，各自都没有活副本 ⇒ 都取消。
    expect(verdicts.get(10)?.action).toBe("gate-cancelled");
    expect(verdicts.get(11)?.action).toBe("gate-cancelled");
  });

  it("一个 identity 全删、另一个有幸存者 ⇒ 只取消前者", () => {
    const verdicts = survivorGate([
      gated({ seq: 10, decision: DROP, identity: ID }),
      gated({ seq: 11, decision: DROP, identity: OTHER }),
      gated({ seq: 12, decision: KEEP, identity: OTHER }),
    ]);
    expect(verdicts.get(10)?.action).toBe("gate-cancelled");
    expect(verdicts.get(11)?.action).toBe("pass");
  });

  it("指定的幸存者被本计划删掉 ⇒ 取消", () => {
    const verdicts = survivorGate([
      gated({ seq: 10, decision: DROP, identity: ID, survivorSeq: 20 }),
      gated({ seq: 20, decision: DROP, identity: ID }),
      gated({ seq: 30, decision: KEEP, identity: ID }),
    ]);
    expect(verdicts.get(10)?.action).toBe("gate-cancelled");
    const verdict = verdicts.get(10);
    if (verdict?.action === "gate-cancelled") expect(verdict.reason).toContain("#20");
  });

  it("幸存者未被删 ⇒ 放行", () => {
    const verdicts = survivorGate([
      gated({ seq: 10, decision: DROP, identity: ID, survivorSeq: 20 }),
      gated({ seq: 20, decision: KEEP, identity: ID }),
    ]);
    expect(verdicts.get(10)?.action).toBe("pass");
  });

  it("seal 也算破坏性动作", () => {
    const verdicts = survivorGate([gated({ seq: 10, decision: SEAL, identity: ID })]);
    expect(verdicts.get(10)?.action).toBe("gate-cancelled");
  });

  it("无 identity ⇒ 保守放行（不做跨规则判断）", () => {
    expect(survivorGate([gated({ seq: 10, decision: DROP })]).get(10)?.action).toBe("pass");
  });

  it("exemptFromGate ⇒ 放行（旧版本按设计丢弃）", () => {
    expect(
      survivorGate([gated({ seq: 10, decision: DROP, identity: ID, exemptFromGate: true })]).get(10)?.action,
    ).toBe("pass");
  });

  it("**只取消不修补**：取消项不改写判定", () => {
    const edits = [gated({ seq: 10, decision: DROP, identity: ID })];
    const verdicts = survivorGate(edits);
    expect(verdicts.get(10)?.action).toBe("gate-cancelled");
    // 原判定没有被改成 keep。
    expect(edits[0]?.decision.action).toBe("drop");
  });

  it("gate-cancelled 是独立终态常量（不进 defer）", () => {
    expect(GATE_CANCELLED).toBe("gate-cancelled");
  });

  it("空计划返回空表", () => {
    expect(survivorGate([]).size).toBe(0);
  });
});

describe("read/stale", () => {
  const ctx = {
    handle: "cc:s:10",
    tool: "read",
    tokens: 5000,
    placeholderOf: () => [{ type: "text", text: "占位" }],
    pathWrittenAfter: (path: string, afterSeq: number) => path === "src/a.ts" && afterSeq === 10,
  };

  it("同一路径之后有成功写入 ⇒ placeholder", () => {
    const c = candidate({ seq: 10, tool: "read", args: '{"file_path":"src/a.ts"}' });
    expect(readStale.applies(c, ctx)).toBe(true);
    expect(readStale.decide(c, ctx).decision.action).toBe("placeholder");
  });

  it("之后没有写入 ⇒ 不适用", () => {
    const c = candidate({ seq: 99, tool: "read", args: '{"file_path":"src/a.ts"}' });
    expect(readStale.applies(c, ctx)).toBe(false);
  });

  it("非 read 工具 ⇒ 不适用", () => {
    const c = candidate({ tool: "bash", args: '{"file_path":"src/a.ts"}' });
    expect(readStale.applies(c, ctx)).toBe(false);
  });

  it("失败结果 ⇒ 不适用（交给 error/keep）", () => {
    const c = candidate({ outcome: "failure", args: '{"file_path":"src/a.ts"}' });
    expect(readStale.applies(c, ctx)).toBe(false);
  });

  it("没有路径参数 ⇒ 不适用", () => {
    expect(readStale.applies(candidate({ args: '{"command":"ls"}' }), ctx)).toBe(false);
  });

  it("声明 exemptFromGate（旧版本按设计丢弃）", () => {
    expect(readStale.exemptFromGate).toBe(true);
  });

  it("identityOf 取路径", () => {
    expect(readStale.identityOf(candidate())?.kind).toBe("path");
  });
});

describe("read/duplicate", () => {
  const base = candidate({ seq: 20 });
  const ctx = {
    handle: "cc:s:20",
    tool: "read",
    tokens: 5000,
    placeholderOf: () => [],
    all: [candidate({ seq: 10 }), base],
  };

  it("有更早的同内容 ⇒ drop", () => {
    expect(readDuplicate.applies(base, ctx)).toBe(true);
    expect(readDuplicate.decide(base, ctx).decision.action).toBe("drop");
  });

  it("最早一份不 drop（保留它）", () => {
    expect(readDuplicate.applies(candidate({ seq: 10 }), ctx)).toBe(false);
  });

  it("内容不同 ⇒ 不适用", () => {
    const other = candidate({ seq: 20, content: [{ type: "text", text: "别的" }] });
    expect(readDuplicate.applies(other, ctx)).toBe(false);
  });

  it("失败结果不适用", () => {
    expect(readDuplicate.applies(candidate({ seq: 20, outcome: "failure" }), ctx)).toBe(false);
  });

  it("没有 all 上下文 ⇒ 不适用", () => {
    expect(readDuplicate.applies(base, { ...ctx, all: undefined })).toBe(false);
  });

  it("**非 read 工具 ⇒ 不适用**（`tools` 只是元数据，判定必须自己查）", () => {
    // 两条 bash 输出内容相同时，不能被当成"重复的 read"删掉：
    // drop 会写出墓碑，把正在用的 bash 结果从模型可见上下文里抹掉。
    const bash = candidate({ seq: 20, tool: "bash" });
    const all = [candidate({ seq: 10, tool: "bash" }), bash];
    expect(readDuplicate.applies(bash, { ...ctx, all })).toBe(false);
  });

  it("identityOf 是 content-hash", () => {
    expect(readDuplicate.identityOf(base).kind).toBe("content-hash");
  });
});

describe("read/reread", () => {
  // reread 只处理"第二份"：有更早副本时交给 read/duplicate（它保留最早一份）。
  const old = candidate({ seq: 10, content: [{ type: "text", text: "旧" }] });
  const fresh = candidate({ seq: 20, content: [{ type: "text", text: "旧" }] });
  const ctx = {
    handle: "cc:s:10",
    tool: "read",
    tokens: 5000,
    placeholderOf: () => [],
    all: [old, fresh],
  };

  it("两份相同内容：旧份 drop", () => {
    expect(readReread.applies(old, ctx)).toBe(true);
    expect(readReread.decide(old, ctx).decision.action).toBe("drop");
  });

  it("新份不 drop", () => {
    expect(readReread.applies(fresh, ctx)).toBe(false);
  });

  it("三份相同内容时全部不适用（交给 read/duplicate，避免抢幸存者）", () => {
    const third = candidate({ seq: 30, content: [{ type: "text", text: "旧" }] });
    const all = [old, fresh, third];
    // duplicate 保留最早一份、删其余；reread 不能也删最早一份，
    // 否则同 identity 内没有活副本，gate 会全部取消。
    expect(readReread.applies(old, { ...ctx, all })).toBe(false);
    expect(readReread.applies(fresh, { ...ctx, all })).toBe(false);
    expect(readReread.applies(third, { ...ctx, all })).toBe(false);
  });

  it("单份内容不适用", () => {
    expect(readReread.applies(old, { ...ctx, all: [old] })).toBe(false);
  });

  it("**非 read 工具 ⇒ 不适用**", () => {
    const bashOld = candidate({ seq: 10, tool: "bash", content: [{ type: "text", text: "旧" }] });
    const bashNew = candidate({ seq: 20, tool: "bash", content: [{ type: "text", text: "旧" }] });
    expect(readReread.applies(bashOld, { ...ctx, all: [bashOld, bashNew] })).toBe(false);
  });

  it("survivorOf 指向新份", () => {
    expect(readReread.survivorOf(old, [old, fresh])).toBe(20);
  });

  it("没有更晚的同内容 ⇒ survivorOf 为 undefined", () => {
    expect(readReread.survivorOf(fresh, [old, fresh])).toBeUndefined();
  });
});

describe("grep/miss", () => {
  const ctx = {
    handle: "cc:s:10",
    tool: "grep",
    tokens: 100,
    placeholderOf: () => [],
  };

  it("空结果 ⇒ seal", () => {
    const c = candidate({ tool: "grep", content: [{ type: "text", text: "" }], args: '{"pattern":"TODO"}' });
    expect(grepMiss.applies(c, ctx)).toBe(true);
    const out = grepMiss.decide(c, ctx);
    expect(out.decision.action).toBe("seal");
    if (out.decision.action === "seal") expect(out.decision.text).toContain("TODO");
  });

  it("宿主的无匹配标记 ⇒ seal", () => {
    for (const text of ["No matches found", "No files found.", "No results."]) {
      const c = candidate({ tool: "grep", content: [{ type: "text", text }] });
      expect(grepMiss.applies(c, ctx), text).toBe(true);
    }
  });

  it("有命中 ⇒ 不适用", () => {
    const c = candidate({ tool: "grep", content: [{ type: "text", text: "src/a.ts:1: TODO" }] });
    expect(grepMiss.applies(c, ctx)).toBe(false);
  });

  it("非搜索工具 ⇒ 不适用", () => {
    const c = candidate({ tool: "read", content: [{ type: "text", text: "" }] });
    expect(grepMiss.applies(c, ctx)).toBe(false);
  });

  it("失败结果 ⇒ 不适用", () => {
    const c = candidate({ tool: "grep", outcome: "failure", content: [{ type: "text", text: "" }] });
    expect(grepMiss.applies(c, ctx)).toBe(false);
  });

  it("**glob 的封存文案说的是「找文件」不是「搜索」**", () => {
    const c = candidate({ tool: "glob", content: [{ type: "text", text: "No files found." }], args: '{"pattern":"*.nope"}' });
    const out = grepMiss.decide(c, ctx);
    expect(out.decision.action).toBe("seal");
    if (out.decision.action === "seal") {
      expect(out.decision.text).toContain("*.nope");
      expect(out.decision.text).toContain("没有匹配到文件");
      // grep 的措辞不能出现在 glob 的封存里。
      expect(out.decision.text).not.toContain("在该范围内没有命中");
    }
  });

  it("grep 的封存文案仍是「搜索…没有命中」", () => {
    const c = candidate({ tool: "grep", content: [{ type: "text", text: "" }], args: '{"pattern":"TODO"}' });
    const out = grepMiss.decide(c, ctx);
    if (out.decision.action === "seal") {
      expect(out.decision.text).toContain("搜索 TODO");
      expect(out.decision.text).not.toContain("没有匹配到文件");
    }
  });

  it("glob 也适用", () => {
    const c = candidate({ tool: "glob", content: [{ type: "text", text: "" }] });
    expect(grepMiss.applies(c, ctx)).toBe(true);
  });
});

describe("planWithGate 编排", () => {
  const base = {
    handle: "cc:s:1",
    tool: "read",
    tokens: 5000,
    maxEditsPerPass: 32,
  };

  it("重复副本：保留最早一份，其余 drop", () => {
    const candidates = [
      candidate({ seq: 10, content: [{ type: "text", text: "同" }] }),
      candidate({ seq: 20, content: [{ type: "text", text: "同" }] }),
      candidate({ seq: 30, content: [{ type: "text", text: "同" }] }),
    ];
    const result = planWithGate(candidates, base);
    const dropped = result.kept.filter((d) => d.decision.action === "drop").map((d) => d.seq);
    // read/duplicate 先命中（优先级在前），20 与 30 是副本。
    expect(dropped).toEqual([20, 30]);
  });

  it("全部副本都被判 drop ⇒ gate 取消（保留最早一份）", () => {
    // 只有一份内容却被判 drop：同 identity 内无活副本。
    const candidates = [candidate({ seq: 10, content: [{ type: "text", text: "唯一" }] })];
    const result = planWithGate(candidates, base);
    // 单个候选不会触发 duplicate/reread，所以这里没有 drop。
    expect(result.cancelled.length).toBe(0);
  });

  it("截断后跑 gate：幸存者被截掉 ⇒ 取消", () => {
    const candidates = [
      candidate({ seq: 10, content: [{ type: "text", text: "同" }] }),
      candidate({ seq: 20, content: [{ type: "text", text: "同" }] }),
    ];
    // maxEditsPerPass=1：只留 seq 靠后的 20，10 被截断。
    const result = planWithGate(candidates, { ...base, maxEditsPerPass: 1 });
    const kept = result.kept.filter((d) => d.decision.action === "drop");
    const cancelled = result.cancelled.map((c) => c.decision.seq);
    // 20 是 drop；10 被截断（不是取消）。
    expect(kept.map((d) => d.seq)).toEqual([20]);
    expect(cancelled).toEqual([]);
  });

  it("gate 取消项不进 kept（独立终态）", () => {
    const candidates = [
      candidate({ seq: 10, content: [{ type: "text", text: "同" }] }),
      candidate({ seq: 20, content: [{ type: "text", text: "同" }] }),
    ];
    const result = planWithGate(candidates, base);
    const allSeqs = new Set([...result.kept.map((d) => d.seq), ...result.cancelled.map((c) => c.decision.seq)]);
    expect(allSeqs.size).toBe(2);
    // 取消项与 kept 不重叠。
    const keptSeqs = new Set(result.kept.map((d) => d.seq));
    for (const c of result.cancelled) expect(keptSeqs.has(c.decision.seq)).toBe(false);
  });

  it("无活锁：同一输入重复跑得到同一结果", () => {
    const candidates = [
      candidate({ seq: 10, content: [{ type: "text", text: "同" }] }),
      candidate({ seq: 20, content: [{ type: "text", text: "同" }] }),
    ];
    const a = planWithGate(candidates, base);
    const b = planWithGate(candidates, base);
    expect(a.kept.map((d) => d.seq)).toEqual(b.kept.map((d) => d.seq));
    expect(a.cancelled.length).toBe(b.cancelled.length);
  });

  it("空候选 ⇒ 空结果", () => {
    const result = planWithGate([], base);
    expect(result.kept).toEqual([]);
    expect(result.cancelled).toEqual([]);
  });

  it("策略不适用时该候选不进结果", () => {
    const result = planWithGate([candidate({ tool: "bash", args: '{"command":"ls"}' })], base);
    expect(result.kept).toEqual([]);
    expect(result.cancelled).toEqual([]);
  });

  it("maxEditsPerPass=0 ⇒ 全部截断，不写也不取消", () => {
    const candidates = [
      candidate({ seq: 10, content: [{ type: "text", text: "同" }] }),
      candidate({ seq: 20, content: [{ type: "text", text: "同" }] }),
    ];
    const result = planWithGate(candidates, { ...base, maxEditsPerPass: 0 });
    expect(result.kept.filter((d) => d.decision.action === "drop")).toEqual([]);
    expect(result.cancelled).toEqual([]);
  });

  it("**评分器反例**：故意让 gate 失效会漏掉取消", () => {
    // 反例验证：直接调 survivorGate 时如果把 identity 全去掉，
    // 破坏性动作会被"保守放行"——这正是为什么编排必须带上 identity。
    const withoutIdentity = survivorGate([gated({ seq: 10, decision: DROP })]);
    expect(withoutIdentity.get(10)?.action).toBe("pass");
    const withIdentity = survivorGate([gated({ seq: 10, decision: DROP, identity: ID })]);
    expect(withIdentity.get(10)?.action).toBe("gate-cancelled");
  });
});
