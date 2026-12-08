/**
 * M4 UI：诊断状态条、策略 tab、诊断接口解析。
 *
 * 组件渲染用 `react-dom/server` 断言**输出内容**，不断言源码类名或常量
 * （WORK_LOG 明确批评过"断言源码里含有某字符串"不是行为测试）。
 */
import { describe, expect, it } from "vite-plus/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContextItem } from "../../src/trajectory/types.js";
import { DiagBar, diagBarModel, entrySummary } from "../../src/client/diag-bar.js";
import { PolicyPanel } from "../../src/client/policy-panel.js";
import { fateKeyOf } from "../../src/client/items.js";
import {
  DiagParseError,
  latestEntry,
  parseDiagEntry,
  parseSessionDiag,
  type DiagEntry,
  type SessionDiag,
} from "../../src/client/session-diag.js";
import { en, zh, type LocaleKey } from "../../src/client/locales.js";

const t = (key: LocaleKey): string => zh[key];

function entry(over: Partial<DiagEntry> = {}): DiagEntry {
  return { at: "2026-01-01T00:00:00.000Z", turn: 3, kind: "skip", message: "原因", ...over };
}

function diag(over: Partial<SessionDiag> = {}): SessionDiag {
  return {
    session: "s",
    disabled: false,
    entries: [],
    enabled: true,
    installed: true,
    minTokens: 20000,
    keepRecentTurns: 1,
    ...over,
  };
}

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

describe("诊断解析", () => {
  it("合法条目解析成功", () => {
    const got = parseDiagEntry(entry({ kind: "pass", edits: 2, freedTokens: 100 }), "e");
    expect(got.kind).toBe("pass");
    expect(got.edits).toBe(2);
  });

  it("非法 kind 抛带字段路径的错误", () => {
    expect(() => parseDiagEntry({ ...entry(), kind: "weird" }, "e")).toThrow(DiagParseError);
  });

  it("缺 message 抛错", () => {
    const { message: _drop, ...rest } = entry();
    expect(() => parseDiagEntry(rest, "e")).toThrow(/message/);
  });

  it("turn 非有限数字抛错", () => {
    expect(() => parseDiagEntry({ ...entry(), turn: Number.NaN }, "e")).toThrow(/turn/);
  });

  it("完整响应解析成功", () => {
    const got = parseSessionDiag({
      session: "s",
      disabled: true,
      entries: [entry()],
      enabled: true,
      installed: true,
      minTokens: 200000,
      keepRecentTurns: 1,
    });
    expect(got.disabled).toBe(true);
    expect(got.entries.length).toBe(1);
    expect(got.enabled).toBe(true);
    expect(got.minTokens).toBe(200000);
  });

  it("缺 enabled 抛错（不回退成推断）", () => {
    expect(() =>
      parseSessionDiag({ session: "s", disabled: false, entries: [], minTokens: 1, keepRecentTurns: 1 }),
    ).toThrow(/enabled/);
  });

  it("minTokens 非数字抛错", () => {
    expect(() =>
      parseSessionDiag({
        session: "s",
        disabled: false,
        entries: [],
        enabled: true,
        installed: true,
        minTokens: "x",
        keepRecentTurns: 1,
      }),
    ).toThrow(/minTokens/);
  });

  it("entries 非数组抛错", () => {
    expect(() =>
      parseSessionDiag({
        session: "s",
        disabled: false,
        entries: {},
        enabled: true,
        installed: true,
        minTokens: 1,
        keepRecentTurns: 1,
      }),
    ).toThrow(/entries/);
  });

  it("disabled 非布尔抛错", () => {
    expect(() =>
      parseSessionDiag({
        session: "s",
        disabled: "yes",
        entries: [],
        enabled: true,
        installed: true,
        minTokens: 1,
        keepRecentTurns: 1,
      }),
    ).toThrow(/disabled/);
  });

  it("latestEntry 取最后一条", () => {
    expect(latestEntry(diag({ entries: [entry({ turn: 1 }), entry({ turn: 2 })] }))?.turn).toBe(2);
    expect(latestEntry(diag())).toBeUndefined();
    expect(latestEntry(undefined)).toBeUndefined();
  });
});

describe("状态条模型", () => {
  it("未开启 ⇒ off", () => {
    expect(diagBarModel(undefined, false).tone).toBe("off");
    // 真实配置为关闭时也显示 off，即使诊断里有记录。
    expect(diagBarModel(diag({ enabled: false, entries: [entry()] }), false).tone).toBe("off");
  });

  it("**配置已开但触发层没装** ⇒ 不把兜底值显示成真实阈值", () => {
    // 宿主在触发层缺失时回传 minTokens=0；若直接显示会变成"minTokens=0"，
    // 看起来像用户把阈值配成了 0。
    const model = diagBarModel(diag({ enabled: true, installed: false, entries: [] }), true);
    expect(model.tone).toBe("off");
    expect(model.titleKey).toBe("diag.notInstalled");
    expect(model.idleNote).toBeUndefined();
  });

  it("**已开启但还没跑过一轮** ⇒ 不再误报成未开启", () => {
    // 这正是用户遇到的现象：配置开了、诊断还空着。
    const model = diagBarModel(diag({ enabled: true, entries: [] }), true);
    expect(model.tone).toBe("active");
    expect(model.titleKey).toBe("diag.none");
  });

  it("已开启但无记录 ⇒ active + 无记录文案", () => {
    const model = diagBarModel(diag(), true);
    expect(model.tone).toBe("active");
    expect(model.titleKey).toBe("diag.none");
  });

  it("有 pass 记录 ⇒ lastPass", () => {
    const model = diagBarModel(diag({ entries: [entry({ kind: "pass" })] }), true);
    expect(model.titleKey).toBe("diag.lastPass");
  });

  it("有 skip 记录 ⇒ lastSkip", () => {
    const model = diagBarModel(diag({ entries: [entry({ kind: "skip" })] }), true);
    expect(model.titleKey).toBe("diag.skip");
  });

  it("有 error 记录 ⇒ lastError", () => {
    const model = diagBarModel(diag({ entries: [entry({ kind: "error" })] }), true);
    expect(model.titleKey).toBe("diag.error");
  });

  it("会话已停用 ⇒ tripped（优先于未开启）", () => {
    expect(diagBarModel(diag({ disabled: true }), false).tone).toBe("tripped");
  });
});

describe("状态条渲染", () => {
  it("未开启时显示设置提示", () => {
    const html = renderToStaticMarkup(DiagBar({ diag: undefined, enabled: false, t }));
    expect(html).toContain(zh["diag.title"]);
    expect(html).toContain(zh["diag.disabled"]);
    expect(html).toContain(zh["diag.off"]);
  });

  it("显示跳过原因全文", () => {
    const html = renderToStaticMarkup(
      DiagBar({
        diag: diag({ entries: [entry({ message: "[12]#3 目标是受保护的 system/message 头" })] }),
        enabled: true,
        t,
      }),
    );
    expect(html).toContain("受保护的 system/message 头");
    expect(html).toContain(zh["diag.skip"]);
  });

  it("显示 pass 的条数与净省", () => {
    const html = renderToStaticMarkup(
      DiagBar({
        diag: diag({ entries: [entry({ kind: "pass", edits: 4, freedTokens: 12000 })] }),
        enabled: true,
        t,
      }),
    );
    expect(html).toContain("4");
    expect(html).toContain("12000");
    expect(html).toContain(zh["diag.freed"]);
  });

  it("已停用时给出停用提示", () => {
    const html = renderToStaticMarkup(DiagBar({ diag: diag({ disabled: true }), enabled: true, t }));
    expect(html).toContain(zh["diag.tripped"]);
  });

  it("轮次号被替换进文案", () => {
    expect(entrySummary(entry({ turn: 7 }), t)).toContain("7");
  });
});

describe("策略 tab", () => {
  // 用元素渲染（不是直接调函数）：含 hooks 的子组件需要 React 的 dispatcher。
  const html = (props: Parameters<typeof PolicyPanel>[0]): string =>
    renderToStaticMarkup(createElement(PolicyPanel, props));

  it("无策略无 fate ⇒ 提示无记录", () => {
    expect(html({ item: item(), t })).toContain(zh["policy.none"]);
  });

  it("item 缺省也不崩", () => {
    expect(html({ t })).toContain(zh["policy.none"]);
  });

  it("显示策略 id、动作、理由", () => {
    const out = html({
      item: item({
        policy: {
          policy: "bash/placeholder",
          decision: { action: "placeholder", content: [], reason: "大输出换成头尾摘录" },
        },
      }),
      t,
    });
    expect(out).toContain("bash/placeholder");
    expect(out).toContain("placeholder");
    expect(out).toContain("大输出换成头尾摘录");
  });

  it("fate 单独显示（调用本身未压、结果被压）", () => {
    expect(html({ item: item({ resultFate: "prune" }), t })).toContain(zh["fate.prune"]);
  });

  it("restored 有独立说明（行内标记归入留，详情要说清）", () => {
    expect(html({ item: item({ fate: "restored" }), t })).toContain(zh["fate.restored"]);
  });

  it("未提供 onRestore ⇒ 不显示恢复按钮", () => {
    expect(html({ item: item({ fate: "prune" }), t })).not.toContain(zh["policy.restore"]);
  });

  it("被压条目 + onRestore ⇒ 显示恢复按钮与说明", () => {
    const out = html({ item: item({ fate: "prune" }), t, onRestore: async () => {} });
    expect(out).toContain(zh["policy.restore"]);
    expect(out).toContain(zh["policy.restoreHint"]);
  });

  it("已恢复的条目不显示恢复按钮", () => {
    const out = html({ item: item({ fate: "restored" }), t, onRestore: async () => {} });
    expect(out).not.toContain(zh["policy.restore"]);
  });

  it("未压缩的条目不显示恢复按钮", () => {
    const out = html({
      item: item({ policy: { policy: "noop/keep", decision: { action: "keep", reason: "保留" } } }),
      t,
      onRestore: async () => {},
    });
    expect(out).not.toContain(zh["policy.restore"]);
  });
});

describe("fate 文案键", () => {
  it("三种 fate 都有独立文案键", () => {
    expect(fateKeyOf("extract")).toBe("fate.extract");
    expect(fateKeyOf("prune")).toBe("fate.prune");
    expect(fateKeyOf("restored")).toBe("fate.restored");
  });

  it("zh 与 en 键集合一致（缺 en 会回退成键名）", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });

  it("新增文案在 zh 与 en 里都非空", () => {
    const added: LocaleKey[] = [
      "fate.restored",
      "diag.title",
      "diag.disabled",
      "diag.enabled",
      "diag.off",
      "diag.tripped",
      "diag.lastPass",
      "diag.edits",
      "diag.freed",
      "diag.skip",
      "diag.error",
      "diag.turn",
      "diag.none",
      "detail.tab.policy",
      "policy.id",
      "policy.version",
      "policy.action",
      "policy.reason",
      "policy.handle",
      "policy.gain",
      "policy.original",
      "policy.replaced",
      "policy.none",
      "policy.restore",
      "policy.restoring",
      "policy.restoreHint",
    ];
    for (const key of added) {
      expect(zh[key].length, `zh.${key}`).toBeGreaterThan(0);
      expect(en[key].length, `en.${key}`).toBeGreaterThan(0);
    }
  });
});
