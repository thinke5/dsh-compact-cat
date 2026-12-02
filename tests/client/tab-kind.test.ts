import { describe, expect, it } from "vite-plus/test";

/**
 * 侧栏入口有两条注册路径，它们都落到宿主的同一个 tab 类型注册表：
 *
 * - 宿主的 `sidebarRightTabs.register({ id, kind, ... })`（导航页与右侧栏 tab）；
 * - dsh-better-sidebar 的 `registerTab({ id, ... })`，它会给**每个** descriptor
 *   用 `kind: descriptor.id` 再注册一个原生 tab 类型。
 *
 * 宿主的规则是：同一个 kind 上不能存在两个 `extension`（见
 * `dsh-client-ui-sidebar-right` 的 `coexists`），第二个会直接抛
 * `tab kind "…" is already registered (extension)`，于是入口少一个。
 * 所以两条路径必须用不同的 kind，只有实现 id 保持唯一。
 */
const HOST_KIND = "dsh-compact-cat::pane";
const BETTER_KIND = "dsh-compact-cat::better";

/** 宿主的 `coexists`：扩展带只能与内置带共存，两个扩展带同 kind 必然冲突。 */
function hostAccepts(existing: readonly string[], band: string): boolean {
  if (existing.length === 0) return true;
  return existing.every((held) => held !== band && held !== "fallback") && band !== "fallback";
}

describe("侧栏入口的两条注册路径", () => {
  it("两条路径不共用 kind，各自都能被宿主接受", () => {
    expect(HOST_KIND).not.toBe(BETTER_KIND);
    expect(hostAccepts([], "extension")).toBe(true);
    expect(hostAccepts(["extension"], "extension")).toBe(false);
  });

  it("真正注册的两个 kind 互不相同", async () => {
    const mod = await loadClientConstants();
    expect(mod.HOST_TAB_KIND).not.toBe(mod.BETTER_TAB_KIND);
  });
});

/** 客户端入口依赖 React，只取常量定义做静态比对。 */
async function loadClientConstants(): Promise<{ HOST_TAB_KIND: string; BETTER_TAB_KIND: string }> {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../../src/client/index.tsx", import.meta.url), "utf8");
  const value = (name: string): string => {
    const match = new RegExp(`export const ${name} = "([^"]+)";`).exec(source);
    if (match === null) throw new Error(`src/client/index.tsx 缺少导出常量 ${name}`);
    return match[1] as string;
  };
  return { HOST_TAB_KIND: value("HOST_TAB_KIND"), BETTER_TAB_KIND: value("BETTER_TAB_KIND") };
}
