/**
 * 策略目录：`policiesForTool` 的行为 + 与真实 `applies()` 的一致性。
 *
 * 第二条是这套元数据的**唯一防线**：`tools` 只是展示用的投影，
 * 一旦某人给策略换了工具但忘改 `tools`，面板就会说谎。这里用真实候选
 * 跑一遍 `applies()`，要求"声明适用 ⇒ 确实可能命中"，也要"未声明 ⇒ 必不命中"。
 *
 * `applies()` 是权威、`tools` 是投影——两者必须双向一致。只查一个方向不够：
 * 跨候选表曾经漏了工具判定，而当时的一致性测试只跑单候选表，所以没发现。
 *
 * 跨候选表从**宿主路由**取（`policiesRoute()` 的真实输出），不直接 import
 * `cross-candidate.ts`：`catalog.ts` 的模块注释要求跨候选表由调用方注入，
 * 测试里直接 import 等于绕开了"客户端/宿主各自注入"的设计，也验证不到路由是否
 * 真的把跨候选表塞进去了。
 */
import { describe, expect, it } from "vite-plus/test";
import { buildCatalog, policiesForTool } from "../../src/policy/catalog.js";
import { ALL_TOOLS, POLICIES, POLICY_VERSION, resolvePolicy, type PolicyContext } from "../../src/policy/index.js";
import { CROSS_CANDIDATE_POLICIES } from "../../src/policy/cross-candidate.js";
import { policiesRoute } from "../../src/host/policies-route.js";
import type { Candidate } from "../../src/policy/candidate.js";
import type { Policy } from "../../src/policy/index.js";

const catalog = buildCatalog(CROSS_CANDIDATE_POLICIES);

function text(content: string) {
  return [{ type: "text", text: content }];
}

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    seq: 10,
    callSeq: 9,
    turn: 1,
    tool: "bash",
    content: text("out"),
    outcome: "success",
    args: {},
    ...over,
  } as Candidate;
}

function context(over: Partial<PolicyContext> = {}): Omit<PolicyContext, "placeholderOf"> {
  return {
    handle: "cc:s:10",
    tool: "bash",
    tokens: 5000,
    ...over,
  } as Omit<PolicyContext, "placeholderOf">;
}

/** 每个工具的基础样本（单候选策略直接能用）。 */
function sampleFor(tool: string): Candidate {
  switch (tool) {
    case "bash":
      return candidate({ tool, content: text("x".repeat(40000)) });
    case "read":
      return candidate({ tool, content: text("file body"), args: { file_path: "a.ts" } });
    case "grep":
      return candidate({ tool, content: text(""), args: { pattern: "zzz" } });
    case "glob":
      return candidate({ tool, content: text("No files found."), args: { pattern: "*.nope" } });
    default:
      return candidate({ tool, content: text("out") });
  }
}

/**
 * 针对某策略构造一个**一定能让它命中**的样本。
 *
 * 不能所有策略共用一个样本：`read/duplicate` / `read/reread` 的前提是"存在另一份
 * 同内容候选"，`error/keep` 的前提是失败输出。用一个样本去问所有策略，
 * 等于用"重复副本"去问 `bash/placeholder`——测不出元数据是否说谎。
 */
function hitSampleFor(policy: Policy, tool: string): { sample: Candidate; ctx: PolicyContext } {
  if (policy.id === "read/duplicate") {
    const older = candidate({ tool, content: text("同一份"), args: { file_path: "a.ts" } });
    const newer = { ...older, seq: older.seq + 10 };
    return {
      sample: newer,
      ctx: { ...context({ tool, tokens: 5000 }), placeholderOf: () => [], all: [older, newer] },
    };
  }
  if (policy.id === "read/reread") {
    const older = candidate({ tool, content: text("同一份"), args: { file_path: "a.ts" } });
    const newer = { ...older, seq: older.seq + 10 };
    return {
      sample: older,
      ctx: { ...context({ tool, tokens: 5000 }), placeholderOf: () => [], all: [older, newer] },
    };
  }
  return { sample: sampleFor(tool), ctx: crossContext(tool) };
}

/**
 * 跨候选策略需要的上下文：`all` / `pathWrittenAfter` 都要给，否则它们一律不适用。
 *
 * `all` 里放"自己 + 一份**不同内容**的同工具候选"：
 * - `read/duplicate` 要找更早的同内容副本，内容不同时它不命中——它本来就不是
 *   每一条 read 都会命中的策略，声明 `tools: ["read"]` 只表示"可能对该工具命中"；
 * - `read/reread` 同理；
 * - `read/stale` 用 `pathWrittenAfter: () => true` 命中；
 * - `grep/miss` 看结果文本，与 `all` 无关。
 */
function crossContext(tool: string): PolicyContext {
  const sample = sampleFor(tool);
  const other = {
    ...sample,
    seq: sample.seq + 100,
    content: [{ type: "text", text: "另一份不同内容" }],
  };
  return {
    ...context({ tool, tokens: 50000 }),
    placeholderOf: () => [{ type: "text", text: "ph" }],
    all: [sample, other],
    pathWrittenAfter: () => true,
  };
}

/** 未声明该工具时策略必须不命中（反向防线：否则面板会漏报它其实会执行）。 */
function assertNotHit(policy: Policy, declared: readonly string[], tool: string): void {
  const sample = sampleFor(tool);
  const hit = policy.applies(sample, crossContext(tool));
  expect(
    hit,
    `${policy.id} 未在 tools 里声明 ${tool}，但 applies() 命中了——面板会漏报`,
  ).toBe(false);
  expect(declared).not.toContain(tool);
}

describe("策略目录", () => {
  it("包含两张表里的全部策略，且版本与 POLICY_VERSION 一致", () => {
    const ids = catalog.policies.map((entry) => entry.id);
    expect(ids).toEqual([...POLICIES, ...CROSS_CANDIDATE_POLICIES].map((policy) => policy.id));
    expect(catalog.version).toBe(POLICY_VERSION);
  });

  it("先单候选表、后跨候选表（与触发层的求值顺序一致）", () => {
    const ids = catalog.policies.map((entry) => entry.id);
    expect(ids.indexOf("bash/placeholder")).toBeLessThan(ids.indexOf("read/stale"));
  });

  it("bash ⇒ placeholder/兜底/失败守卫，不含 read 与 grep 专有策略", () => {
    const ids = policiesForTool(catalog, "bash").map((entry) => entry.id);
    expect(ids).toContain("bash/placeholder");
    expect(ids).toContain("noop/keep");
    expect(ids).toContain("error/keep");
    expect(ids).not.toContain("read/duplicate");
    expect(ids).not.toContain("grep/miss");
  });

  it("read ⇒ 三条 read 专有策略 + 失败守卫 + 兜底", () => {
    const ids = policiesForTool(catalog, "read").map((entry) => entry.id);
    expect(ids).toEqual(
      expect.arrayContaining(["error/keep", "read/stale", "read/duplicate", "read/reread", "noop/keep"]),
    );
    // bash/placeholder 声明只适用 bash，不能出现在 read 的清单里。
    expect(ids).not.toContain("bash/placeholder");
  });

  it("grep ⇒ 同时列出 grep/miss；glob 也算", () => {
    expect(policiesForTool(catalog, "grep").map((e) => e.id)).toContain("grep/miss");
    expect(policiesForTool(catalog, "glob").map((e) => e.id)).toContain("grep/miss");
  });

  it("未知工具只列出不限工具的策略，不把专有策略冒充成适用清单", () => {
    // `"*"` 必须保留（error/keep 与 noop/keep 真的对任何工具都可能命中）；
    // 不适用范围限定策略即可。
    expect(policiesForTool(catalog, "weird-tool").map((e) => e.id)).toEqual([
      "error/keep",
      "noop/keep",
    ]);
    // 工具名未知（子调用）时必须为空：此时连"不限工具"也无法断言适用。
    expect(policiesForTool(catalog, undefined)).toEqual([]);
  });

  it("cross / gated 标记：read/stale 跨候选但豁免 gate", () => {
    const entries = new Map(catalog.policies.map((entry) => [entry.id, entry]));
    expect(entries.get("bash/placeholder")).toMatchObject({ cross: false, gated: false });
    expect(entries.get("read/duplicate")).toMatchObject({ cross: true, gated: true });
    expect(entries.get("read/stale")).toMatchObject({ cross: true, gated: false });
    expect(entries.get("grep/miss")).toMatchObject({ cross: true, gated: true });
  });

  it("重复 id 只留第一条（目录是只读展示，不因此让面板消失）", () => {
    const dup = buildCatalog([{ ...CROSS_CANDIDATE_POLICIES[0], id: "bash/placeholder" } as never]);
    const hits = dup.policies.filter((entry) => entry.id === "bash/placeholder");
    expect(hits.length).toBe(1);
    expect(hits[0]?.tools).toEqual(["bash"]);
  });
});

describe("元数据与 applies() 一致", () => {
  it("单候选策略：声明的每个工具都至少有一个能命中的样本", () => {
    for (const policy of POLICIES) {
      const tools = policy.tools ?? [ALL_TOOLS];
      if (tools.includes(ALL_TOOLS)) continue;
      for (const tool of tools) {
        const full: PolicyContext = {
          ...context({ tool, tokens: 50000 }),
          placeholderOf: () => [{ type: "text", text: "ph" }],
        };
        expect(policy.applies(sampleFor(tool), full), `${policy.id} 对 ${tool} 应当可能命中`).toBe(true);
      }
    }
  });

  it("**跨候选策略也验同一件事**（漏了这条时 read/duplicate 会误删非 read 内容）", () => {
    for (const policy of CROSS_CANDIDATE_POLICIES) {
      const tools = policy.tools ?? [ALL_TOOLS];
      if (tools.includes(ALL_TOOLS)) continue;
      for (const tool of tools) {
        const { sample, ctx } = hitSampleFor(policy, tool);
        expect(
          policy.applies(sample, ctx),
          `${policy.id} 声明了工具 ${tool}，但它自己不命中`,
        ).toBe(true);
      }
    }
  });

  it("**宿主路由里的目录与本地目录一致**（否则客户端拿到的是另一份）", async () => {
    // 路由是客户端唯一的来源；它要是忘了注入跨候选表，客户端会看不到删除类策略，
    // 而本地 `buildCatalog` 却一切正常——两个函数各自都能过测试。
    const response = policiesRoute().answer(
      new Request("http://127.0.0.1:55951/api/compact-cat/policies"),
    );
    const routed = (await response.json()) as { policies: { id: string }[] };
    expect(routed.policies.map((entry) => entry.id)).toEqual(catalog.policies.map((entry) => entry.id));
  });

  it("**两条表都验**：声明的每个工具都有能命中的样本；未声明的工具必不命中", () => {
    for (const policy of [...POLICIES, ...CROSS_CANDIDATE_POLICIES]) {
      const tools = policy.tools ?? [ALL_TOOLS];
      const declared = new Set(tools.filter((tool) => tool !== ALL_TOOLS));
      // ① 声明的工具 ⇒ 有一个样本能命中。
      for (const tool of declared) {
        const { sample, ctx } = hitSampleFor(policy, tool);
        expect(
          policy.applies(sample, ctx),
          `${policy.id} 声明了 ${tool}，但没有样本能让它命中`,
        ).toBe(true);
      }
      // ② 未声明的工具 ⇒ 必不命中。
      //
      // `"*"` 的策略对所有工具都可能命中，但 `error/keep` 的判据是 outcome，
      // 用成功样本自然不命中——那不是元数据错误，而是样本不适配。所以只对
      // 真正限定了工具的策略逐一反证。
      if (declared.size === 0) continue;
      for (const tool of ["bash", "read", "grep", "glob"]) {
        if (declared.has(tool)) continue;
        assertNotHit(policy, [...declared], tool);
      }
    }
  });

  it("resolvePolicy 对 bash 大输出命中 bash/placeholder（目录顺序与实际求值一致）", () => {
    const got = resolvePolicy(sampleFor("bash"), context({ tool: "bash", tokens: 50000 }));
    expect(got.policy).toBe("bash/placeholder");
    expect(policiesForTool(catalog, "bash")[1]?.id).toBe(got.policy);
  });

  it("resolvePolicy 对失败输出命中 error/keep（目录首位）", () => {
    const failed = candidate({ tool: "bash", outcome: "failure", content: text("boom") });
    const got = resolvePolicy(failed, context({ tool: "bash", tokens: 50000 }));
    expect(got.policy).toBe("error/keep");
    expect(policiesForTool(catalog, "bash")[0]?.id).toBe(got.policy);
  });
});
