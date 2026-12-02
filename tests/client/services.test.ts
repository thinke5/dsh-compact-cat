import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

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

describe("客户端服务读取", () => {
  it("inject 里声明的服务清单是显式的", () => {
    const inject = /export const inject = \[([^\]]*)\]/.exec(source)?.[1] ?? "";
    expect(inject).toContain('"slots"');
    expect(inject).toContain('"locale"');
  });

  it("渲染路径不直接读未注入的访问器", () => {
    const body = /function viewOf[\s\S]*?\n}/.exec(source)?.[0] ?? "";
    // sidebarRight 不在 inject 里，直接 `root.sidebarRight` 会抛错。
    expect(body).not.toMatch(/root\.sidebarRight/);
    expect(body).toContain("optionalService");
  });

  it("optionalService 对未注入的访问器不抛错", async () => {
    const { optionalService } = await import("../../src/client/services.js");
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
});
