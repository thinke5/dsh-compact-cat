import { describe, expect, it } from "vite-plus/test";
import { BETTER_TAB_KIND, HOST_TAB_KIND, TAB_ID } from "../../src/client/index.js";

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
describe("侧栏入口的两条注册路径", () => {
  it("两个 kind 互不相同", () => {
    expect(HOST_TAB_KIND).not.toBe(BETTER_TAB_KIND);
  });

  it("两个 kind 各自合法：非空字符串，挂在同一个包名前缀下", () => {
    for (const kind of [HOST_TAB_KIND, BETTER_TAB_KIND]) {
      expect(typeof kind).toBe("string");
      expect(kind.length).toBeGreaterThan(0);
      expect(kind.startsWith(`${TAB_ID}::`)).toBe(true);
    }
  });

  it("kind 里不含空白与斜杠（宿主注册表按 kind 做键）", () => {
    for (const kind of [HOST_TAB_KIND, BETTER_TAB_KIND]) {
      expect(kind).not.toMatch(/[\s/]/);
    }
  });
});
