/**
 * 插件页配置表单。
 *
 * 关键事实（都是实测踩出来的）：
 * 1. 宿主插件页**没有** schema 自动表单渲染器，表单必须自己往 slot 注册。
 * 2. 用 `plugins.bundle.config`（key = **包名**），不是 row slot（key = `<包名>#<行 id>`）。
 * 3. **不依赖 primitives**：`globalThis.require` 在宿主客户端包里取不到它。
 *    直接用 `configForms.get(ns)` 的 scope（getSnapshot / subscribe / set）自绘。
 */
import { describe, expect, it } from "vite-plus/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ADVANCED_FIELDS,
  ALL_FIELDS,
  BASIC_FIELDS,
  BUNDLE_CONFIG_KEY,
  CONFIG_NS,
  createSettingsPage,
  valueOf,
  type FieldSpec,
  type SettingsScope,
} from "../../src/client/config-page.js";
import { PLUGIN_DEFAULTS } from "../../src/config/defaults.js";
import { en, zh } from "../../src/client/locales.js";

/** 假 scope：可读、可订阅、可写。 */
function fakeScope(over: Partial<SettingsScope> = {}): SettingsScope & { written: [string, unknown][] } {
  const written: [string, unknown][] = [];
  const snapshot = {
    status: "ready",
    writable: true,
    value: { compactionEnabled: false, keepRecentTurns: 1 } as unknown,
  };
  return {
    written,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: async (field, value) => {
      written.push([field, value]);
    },
    ...over,
  };
}

const t = (key: string): string => zh[key as keyof typeof zh] ?? key;

describe("slot 身份", () => {
  it("命名空间是 profile 里的条目 id", () => {
    expect(CONFIG_NS).toBe("compaction-spine");
  });

  it("bundle slot 的 key 必须是包名（宿主 configured = ledger.bundles.has(pkg.name)）", () => {
    expect(BUNDLE_CONFIG_KEY).toBe("dsh-compact-cat");
    // 不是 `<包名>#<行 id>`：那是 plugins.row.config 的规则。
    expect(BUNDLE_CONFIG_KEY).not.toContain("#");
  });
});

describe("字段声明", () => {
  it("覆盖全部插件配置键", () => {
    const fields = ALL_FIELDS.map((spec) => spec.field).sort();
    expect(fields).toEqual(Object.keys(PLUGIN_DEFAULTS).sort());
  });

  it("常用组与高级组不重叠", () => {
    const basic = new Set(BASIC_FIELDS.map((f) => f.field));
    for (const spec of ADVANCED_FIELDS) expect(basic.has(spec.field)).toBe(false);
  });

  it("总开关在常用组（默认展开）", () => {
    expect(BASIC_FIELDS.some((f) => f.field === "compactionEnabled")).toBe(true);
  });

  it("每个字段都有标签与说明文案键", () => {
    for (const spec of ALL_FIELDS) {
      expect(zh[spec.label as keyof typeof zh], spec.field).toBeTruthy();
      expect(zh[spec.hint as keyof typeof zh], spec.field).toBeTruthy();
    }
  });

  it("每个字段的文案在 en 里也有", () => {
    for (const spec of ALL_FIELDS) {
      expect(en[spec.label as keyof typeof en], `${spec.field} label`).toBeTruthy();
      expect(en[spec.hint as keyof typeof en], `${spec.field} hint`).toBeTruthy();
    }
  });

  it("每个字段的 kind 合法", () => {
    for (const spec of ALL_FIELDS) {
      expect(["boolean", "number", "text"], spec.field).toContain(spec.kind);
    }
  });

  it("按类型分派：布尔/数字/文本各有字段", () => {
    const kinds = new Set(ALL_FIELDS.map((f) => f.kind));
    expect(kinds).toEqual(new Set(["boolean", "number", "text"]));
  });
});

describe("valueOf", () => {
  it("读出字段值", () => {
    expect(valueOf({ value: { a: 1 } }, "a")).toBe(1);
  });

  it("value 不是对象时返回 undefined", () => {
    expect(valueOf({ value: null }, "a")).toBeUndefined();
    expect(valueOf({ value: "x" }, "a")).toBeUndefined();
  });

  it("缺字段返回 undefined", () => {
    expect(valueOf({ value: {} }, "a")).toBeUndefined();
  });
});

describe("配置页渲染", () => {
  function render(scope: SettingsScope, props: Record<string, unknown> = {}): string {
    const Page = createSettingsPage(scope);
    return renderToStaticMarkup(createElement(Page, { t, ...props }));
  }

  it("summary 视图只给一行摘要", () => {
    expect(render(fakeScope(), { view: "summary" })).toBe(zh["config.summary"]);
  });

  it("渲染全部字段的控件", () => {
    const html = render(fakeScope());
    for (const spec of ALL_FIELDS) {
      expect(html, spec.field).toContain(`compact-cat-${spec.field}`);
    }
  });

  it("布尔字段渲染成 checkbox", () => {
    const html = render(fakeScope());
    expect(html).toContain('type="checkbox"');
  });

  it("数字字段渲染成 number 输入", () => {
    const html = render(fakeScope());
    expect(html).toContain('type="number"');
  });

  it("文本字段渲染成 text 输入", () => {
    const html = render(fakeScope());
    expect(html).toContain('type="text"');
  });

  it("常用组与高级组都出现，高级组折叠", () => {
    const html = render(fakeScope());
    expect(html).toContain(zh["config.basic"]);
    expect(html).toContain(zh["config.advanced"]);
    expect(html).toContain("<details");
  });

  it("不可写时控件禁用并给出提示", () => {
    const scope = fakeScope({
      getSnapshot: () => ({ status: "ready", writable: false, value: {} }),
    });
    const html = render(scope);
    expect(html).toContain("disabled");
    expect(html).toContain(zh["config.unavailable"]);
  });

  it("未就绪时只显示加载提示", () => {
    const scope = fakeScope({
      getSnapshot: () => ({ status: "loading", writable: false, value: undefined }),
    });
    expect(render(scope)).toContain(zh["config.loading"]);
  });

  it("字段值从快照透传到控件", () => {
    const scope = fakeScope({
      getSnapshot: () => ({
        status: "ready",
        writable: true,
        value: { compactionEnabled: true, keepRecentTurns: 3 },
      }),
    });
    const html = render(scope);
    expect(html).toContain("checked");
    expect(html).toContain('value="3"');
  });

  it("没有 t 时用键名兜底（不崩）", () => {
    const Page = createSettingsPage(fakeScope());
    const html = renderToStaticMarkup(createElement(Page, {}));
    expect(html).toContain("config.basic");
  });
});

describe("写入", () => {
  it("scope.set 收到字段名与值", async () => {
    const scope = fakeScope();
    await scope.set("compactionEnabled", true);
    expect(scope.written).toEqual([["compactionEnabled", true]]);
  });
});

describe("locale 完整性", () => {
  it("zh 与 en 键集合一致", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });

  it("配置文案在 zh 与 en 里都非空", () => {
    const keys = Object.keys(zh).filter((key) => key.startsWith("config."));
    expect(keys.length).toBeGreaterThan(20);
    for (const key of keys) {
      expect(zh[key as keyof typeof zh].length, `zh.${key}`).toBeGreaterThan(0);
      expect(en[key as keyof typeof en].length, `en.${key}`).toBeGreaterThan(0);
    }
  });
});

describe("字段类型守卫", () => {
  it("FieldSpec 的 kind 是联合类型", () => {
    const spec: FieldSpec = { field: "x", label: "config.basic", hint: "config.basic", kind: "text" };
    expect(spec.kind).toBe("text");
  });
});
