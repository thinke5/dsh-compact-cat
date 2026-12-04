import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import type { ContextItem } from "../../src/trajectory/types.js";
import { tintOf } from "../../src/client/items.js";

/**
 * 暗色适配：宿主在 <body> 上切换 `data-ds-dark-theme`（见 dsh-client-ui-theme 的
 * design-platform.css），面板必须跟着变，不能自带一套固定浅色。
 *
 * 踩过的坑：早期 `.cc-root` 写死了 `--dsw-alias-*` 的浅色值，而宿主根本没有
 * `border-neutral` / `border-subtle` / `accent-primary` 这几个变量，结果面板永远是浅色。
 */
const css = readFileSync(new URL("../../src/client/styles.css", import.meta.url), "utf8");

/** 宿主 design-platform.css 里真实定义的语义变量。 */
const HOST_ALIAS = /^--dsw-alias-(label-(primary|secondary)|bg-layer-[123]|bg-mask-3)$/;

/** `tintOf` 可能给出的五种配色，必须与 CSS 里 `--cc-color-*` 一一对应。 */
const TINTS = ["user", "inject", "assistant", "call", "sub"] as const;

function node(kind: ContextItem["kind"]): ContextItem {
  return {
    id: "i1",
    ref: { seq: 1 },
    kind,
    label: "x",
    visible: true,
    tokens: { input: 0, output: 0 },
    children: [],
  } as ContextItem;
}

describe("暗色主题跟随宿主", () => {
  it("不在面板上重定义宿主的语义变量", () => {
    expect(css).not.toMatch(/^\s*--dsw-alias-[a-z0-9-]+\s*:/m);
  });

  it("只用宿主真实存在的语义变量", () => {
    const used = new Set(
      [...css.matchAll(/var\((--dsw-alias-[a-z0-9-]+)/g)].map((match) => match[1]),
    );
    const unknown = [...used].filter((name) => !HOST_ALIAS.test(name));
    expect(unknown).toEqual([]);
  });

  it("有暗色覆盖块，并且按宿主属性选择", () => {
    expect(css).toMatch(/body\[data-ds-dark-theme\] \.cc-root\s*\{/);
  });

  it("条目配色只由 CSS 的 data-tint 决定，组件只给出 tint 名", () => {
    // 组件侧只产出 tint 名，颜色解析全在 CSS 里（内联 var() 缺变量时整条色条会消失）。
    for (const kind of ["user", "inject", "assistant", "call", "sub", "compaction"] as const) {
      expect(TINTS).toContain(tintOf(node(kind)));
    }
    for (const tint of TINTS) {
      expect(css).toMatch(
        new RegExp(
          `\\.cc-row\\[data-tint="${tint}"\\]\\s*\\{\\s*--cc-color: var\\(--cc-color-${tint}\\)`,
        ),
      );
    }
  });

  it("硬编码颜色只出现在主题变量里", () => {
    const lines = css.split("\n");
    const offenders = lines.filter(
      (line) => /#[0-9a-fA-F]{3,6}\b|rgba?\(/.test(line) && !/^\s*--cc-[\w-]+\s*:/.test(line),
    );
    expect(offenders).toEqual([]);
  });
});
