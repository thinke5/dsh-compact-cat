/**
 * 策略目录的客户端侧：运行时校验 + 面板渲染。
 *
 * 两个必须守住的东西：
 * 1. **校验失败要指到字段**。面板读坏数据只会一片空白，报错位置离原因很远。
 * 2. **面板不能说谎**。"工具未知"与"读不到清单"都不能显示成"没有适用策略"——
 *    前者是子调用，后者是路由没就绪，用户会据此得出错误结论。
 */
import { describe, expect, it } from "vite-plus/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContextItem } from "../../src/trajectory/types.js";
import {
  PolicyParseError,
  catalogForTool,
  parsePolicyCatalog,
  type PolicyCatalogData,
  type PolicyCatalogEntry,
} from "../../src/client/policies.js";
import { PolicyPanel } from "../../src/client/policy-panel.js";
import { en, zh, type LocaleKey } from "../../src/client/locales.js";

const t = (key: LocaleKey): string => zh[key];

function item(over: Partial<ContextItem> = {}): ContextItem {
  return {
    id: "i1",
    ref: { seq: 42 },
    kind: "call",
    tool: "bash",
    label: "bash ls",
    visible: true,
    tokens: { input: 0 },
    children: [],
    ...over,
  } as ContextItem;
}

function entry(over: Partial<PolicyCatalogEntry> = {}): PolicyCatalogEntry {
  return { id: "bash/placeholder", tools: ["bash"], cross: false, gated: false, ...over };
}

function catalog(policies: PolicyCatalogEntry[] = [entry()]): PolicyCatalogData {
  return { version: 1, policies };
}

describe("策略目录解析", () => {
  it("合法响应解析成功", () => {
    const got = parsePolicyCatalog({
      version: 2,
      policies: [entry({ id: "read/stale", tools: ["read"], cross: true, gated: false })],
    });
    expect(got.version).toBe(2);
    expect(got.policies[0]?.cross).toBe(true);
  });

  it("缺 version 抛带字段名的错", () => {
    expect(() => parsePolicyCatalog({ policies: [] })).toThrow(/version/);
  });

  it("policies 非数组抛错", () => {
    expect(() => parsePolicyCatalog({ version: 1, policies: {} })).toThrow(/policies/);
  });

  it("条目缺 id 时错误信息带下标", () => {
    try {
      parsePolicyCatalog({ version: 1, policies: [{ ...entry(), id: "" }] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PolicyParseError);
      expect((error as PolicyParseError).field).toBe("policies[0].id");
    }
  });

  it("tools 含非字符串抛错", () => {
    expect(() => parsePolicyCatalog({ version: 1, policies: [{ ...entry(), tools: [1] }] })).toThrow(
      /tools/,
    );
  });

  it("cross/gated 必须是布尔", () => {
    expect(() =>
      parsePolicyCatalog({ version: 1, policies: [{ ...entry(), cross: "yes" }] }),
    ).toThrow(/cross/);
    expect(() =>
      parsePolicyCatalog({ version: 1, policies: [{ ...entry(), gated: 1 }] }),
    ).toThrow(/gated/);
  });
});

describe("按工具过滤", () => {
  it("有 match 时以 match 为准", () => {
    const got = catalogForTool(
      catalog([entry({ id: "a", match: true }), entry({ id: "b", match: false })]),
      "bash",
    );
    expect(got.map((e) => e.id)).toEqual(["a"]);
  });

  it("无 match 时回退到 tools 自行判断（全表响应可用）", () => {
    const got = catalogForTool(
      catalog([
        entry({ id: "a", tools: ["bash"] }),
        entry({ id: "b", tools: ["*"] }),
        entry({ id: "c", tools: ["read"] }),
      ]),
      "bash",
    );
    expect(got.map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("工具未知返回空数组", () => {
    expect(catalogForTool(catalog(), undefined)).toEqual([]);
    expect(catalogForTool(catalog(), "")).toEqual([]);
  });
});

describe("策略 tab 渲染可能应用的策略", () => {
  const html = (props: Parameters<typeof PolicyPanel>[0]): string =>
    renderToStaticMarkup(createElement(PolicyPanel, props));

  it("列出清单里的策略 id", () => {
    const out = html({
      item: item(),
      t,
      policies: [entry(), entry({ id: "noop/keep", tools: ["*"] })],
    });
    expect(out).toContain("bash/placeholder");
    expect(out).toContain("noop/keep");
    expect(out).toContain(zh["policy.applicable"]);
    expect(out).toContain(zh["policy.firstMatch"]);
  });

  it("跨候选与 gate 标记被文字说明（不靠颜色或图标）", () => {
    const out = html({
      item: item({ tool: "read" }),
      t,
      policies: [entry({ id: "read/stale", tools: ["read"], cross: true, gated: false })],
    });
    expect(out).toContain(zh["policy.cross"]);
    expect(out).not.toContain(zh["policy.gated"]);
  });

  it("不限工具的条目显示“不限工具”而不是星号", () => {
    const out = html({ item: item(), t, policies: [entry({ id: "noop/keep", tools: ["*"] })] });
    expect(out).toContain(zh["policy.allTools"]);
    expect(out).not.toContain("*");
  });

  it("没有压缩记录时仍然显示策略清单（用户多半就是在问“为什么没压我”）", () => {
    const out = html({ item: item(), t, policies: [entry()] });
    expect(out).toContain(zh["policy.none"]);
    expect(out).toContain("bash/placeholder");
  });

  it("两个区块各有标题：命中记录在前，可能应用的策略在后", () => {
    const out = html({ item: item(), t, policies: [entry()] });
    const hit = out.indexOf(zh["policy.hit"]);
    const applicable = out.indexOf(zh["policy.applicable"]);
    expect(hit).toBeGreaterThanOrEqual(0);
    expect(applicable).toBeGreaterThan(hit);
    // 两个 section 而不是一个平铺的 dl：顺序之外还要有视觉分块。
    expect(out.match(/cc-policy-section"/g)?.length).toBe(2);
  });

  it("命中区块只写事实：列出策略 id / 判定 / 理由与处理结果", () => {
    const out = html({
      item: item({
        fate: "prune",
        policy: {
          policy: "bash/placeholder",
          decision: { action: "placeholder", content: [], reason: "大输出换成头尾摘录" },
        },
      }),
      t,
      policies: [entry()],
    });
    const hitBlock = out.slice(out.indexOf(zh["policy.hit"]), out.indexOf(zh["policy.applicable"]));
    expect(hitBlock).toContain("bash/placeholder");
    expect(hitBlock).toContain("placeholder");
    expect(hitBlock).toContain("大输出换成头尾摘录");
    expect(hitBlock).toContain(zh["fate.prune"]);
    // 清单属于第二块，不该混进命中区块。
    expect(hitBlock).not.toContain(zh["policy.firstMatch"]);
  });

  it("工具未知时说清楚无法判定，且不列任何策略", () => {
    const out = html({
      item: item({ tool: undefined, kind: "sub" }),
      t,
      policies: [entry()],
    });
    expect(out).toContain(zh["policy.noTool"]);
    expect(out).not.toContain("bash/placeholder");
  });

  it("没取到清单与“没有适用策略”是两种文案", () => {
    const unknown = html({ item: item(), t });
    const empty = html({ item: item(), t, policies: [] });
    expect(unknown).toContain(zh["policy.catalogUnavailable"]);
    expect(empty).toContain(zh["policy.noApplicable"]);
    expect(unknown).not.toContain(zh["policy.noApplicable"]);
    expect(empty).not.toContain(zh["policy.catalogUnavailable"]);
  });

  it("detail 缺省（没有可对应条目）时只提示无记录，不崩", () => {
    expect(html({ t })).toContain(zh["policy.none"]);
  });
});

describe("新增文案键", () => {
  it("zh 与 en 都非空且键集合一致", () => {
    const added: LocaleKey[] = [
      "policy.hit",
      "policy.hitHint",
      "policy.applicable",
      "policy.allTools",
      "policy.cross",
      "policy.gated",
      "policy.separator",
      "policy.noTool",
      "policy.noApplicable",
      "policy.catalogUnavailable",
      "policy.firstMatch",
    ];
    for (const key of added) {
      expect(zh[key].length, `zh 缺 ${key}`).toBeGreaterThan(0);
      expect(en[key].length, `en 缺 ${key}`).toBeGreaterThan(0);
    }
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });
});
