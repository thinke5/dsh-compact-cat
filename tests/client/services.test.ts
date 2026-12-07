import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { optionalService } from "../../src/client/services.js";
import { apply, inject } from "../../src/client/index.js";

/**
 * 宿主只为 `static inject` 里声明过的服务挂访问器，其余一律抛
 * `cannot get property "…" without inject`。
 *
 * 侧栏 tab 的主体渲染在 slot 里，那里抛出的异常会被宿主记成
 * `slot entry crashed in 'sidebar.right.pane.tab'`，界面上表现为
 * “tab 打开了但正文一片空白”。所以 `apply()` 里读的每个服务都必须走
 * `ctx.get(...)`，且不能依赖访问器。
 */
const source = readFileSync(new URL("../../src/client/index.tsx", import.meta.url), "utf8");

/**
 * 一个只声明了 `slots` / `locale` 的宿主上下文：其余属性访问一律抛错
 * （与真实宿主一致），只有 `get` 能取到已提供的服务。
 */
function strictContext(provided: Record<string, unknown> = {}): {
  ctx: Parameters<typeof apply>[0];
  effects: (() => void)[];
  registered: unknown[];
  disposes: () => number;
} {
  const effects: (() => void)[] = [];
  const registered: unknown[] = [];
  let disposed = 0;
  const base = {
    get(name: string): unknown {
      return provided[name];
    },
    effect(callback: () => unknown): unknown {
      const result = callback();
      effects.push(() => {
        const dispose = result as { dispose?: () => void } | (() => void) | undefined;
        if (typeof dispose === "function") dispose();
        else if (typeof dispose?.dispose === "function") dispose.dispose();
        disposed += 1;
      });
      return result;
    },
    locale: {
      register: () => () => {
        disposed += 1;
      },
    },
    slots: {
      inject: (_name: string, register: () => unknown) => register() as () => void,
      register: (_options: unknown, component: unknown) => {
        registered.push(component);
        return () => {
          disposed += 1;
        };
      },
    },
  };
  // 未注入的服务：属性访问即抛错。
  for (const name of ["sidebarRight", "sidebarRightTabs", "betterSidebar"]) {
    Object.defineProperty(base, name, {
      get() {
        throw new Error(`cannot get property "${name}" without inject`);
      },
    });
  }
  return {
    ctx: base as unknown as Parameters<typeof apply>[0],
    effects,
    registered,
    disposes: () => disposed,
  };
}

describe("客户端服务读取", () => {
  it("inject 里声明的服务清单是显式的", () => {
    expect(inject).toContain("slots");
    expect(inject).toContain("locale");
    // 可选服务不进静态 inject：它们可能晚就绪，也可能没装。
    expect(inject).not.toContain("sidebarRightTabs");
    expect(inject).not.toContain("betterSidebar");
  });

  it("注册路径只走 optionalService，不直接读未注入的访问器", () => {
    // `scoped.sidebarRightTabs` 这类直接访问在无 inject 的退化路径上会抛错。
    expect(source).not.toMatch(/scoped as ClientContext &/);
    expect(source).toContain('optionalService<ClientContext["sidebarRightTabs"]>(scoped, "sidebarRightTabs")');
    expect(source).toContain('optionalService<BetterSidebarFace>(scoped, "betterSidebar")');
  });

  it("optionalService 对未注入的访问器不抛错", () => {
    const guarded = {
      get: (name: string) => (name === "sidebarRight" ? { openTab: () => {} } : undefined),
      get sidebarRight(): unknown {
        throw new Error('cannot get property "sidebarRight" without inject');
      },
    };
    expect(optionalService(guarded, "sidebarRight")).toEqual({ openTab: expect.any(Function) });
    expect(optionalService(guarded, "missing")).toBeUndefined();
    expect(optionalService(undefined, "anything")).toBeUndefined();
  });

  it("没有 ctx.inject 时退化路径不抛错，且不注册任何 tab", () => {
    const host = strictContext();
    expect(() => apply(host.ctx)).not.toThrow();
    // 侧栏 slot 仍照常注册；两条 tab 路径因服务缺失而放弃。
    expect(host.registered).toHaveLength(1);
    // 生命周期清理：每个 effect 都能安全 dispose，且确实释放了注册。
    expect(() => host.effects.forEach((dispose) => dispose())).not.toThrow();
    expect(host.disposes()).toBeGreaterThan(0);
  });

  it("没有 better-sidebar 时回退宿主 tab 注册表", () => {
    const calls: string[] = [];
    const host = strictContext({
      sidebarRightTabs: {
        register: (definition: { kind: string }) => {
          calls.push(`tabs:${definition.kind}`);
          return () => undefined;
        },
      },
    });
    expect(() => apply(host.ctx)).not.toThrow();
    expect(calls).toContain("tabs:dsh-compact-cat::pane");
  });

  it("better-sidebar 存在时只注册它（两条都注册会在导航页出现两个入口）", () => {
    const calls: string[] = [];
    const host = strictContext({
      sidebarRightTabs: {
        register: (definition: { kind: string }) => {
          calls.push(`tabs:${definition.kind}`);
          return () => undefined;
        },
      },
      betterSidebar: {
        registerTab: (descriptor: { id: string }) => {
          calls.push(`better:${descriptor.id}`);
          return () => undefined;
        },
      },
    });
    expect(() => apply(host.ctx)).not.toThrow();
    // better-sidebar 已就绪 ⇒ 只走它，宿主 tab 注册表不再注册（否则导航页两个入口）。
    expect(calls).toEqual(["better:dsh-compact-cat::better"]);
    expect(calls).not.toContain("tabs:dsh-compact-cat::pane");
  });
});
