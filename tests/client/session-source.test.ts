import { describe, expect, it } from "vite-plus/test";
import { BETTER_TAB_KIND, HOST_TAB_KIND, TAB_ID, resolveSessionId } from "../../src/client/index.js";

/**
 * 侧栏 tab 的会话 id 来自 slot 的**会话作用域 standard props**（`props.sessionId`），
 * 不在 `props.tab` 记录里——宿主把 tab 记录与会话分开存放
 * （`store.bySession[sessionId].layout.tabs[tabId]`），`tab` 里没有 sessionId。
 *
 * 早期只读 `tab.sessionId` / `sideSessionId`，二者都拿不到，结果
 * `sessionId === undefined`，面板直接走空态、一次取数都不发，表现为打开后一片空白。
 */
describe("侧栏 tab 的会话来源", () => {
  it("优先用 slot 直接注入的 props.sessionId", () => {
    expect(resolveSessionId({ sessionId: "s1" })).toBe("s1");
    // useTabInfo 返回的 tab 记录里即使有 sessionId，也压不过直接注入
    expect(resolveSessionId({ sessionId: "s1" }, { tab: { sessionId: "old" } })).toBe("s1");
  });

  it("没有直接注入时依次回退到 tab 记录与 sideSessionId", () => {
    expect(resolveSessionId({ tab: { sessionId: "from-tab" } })).toBe("from-tab");
    expect(resolveSessionId({}, { tab: { sessionId: "from-info" } })).toBe("from-info");
    expect(resolveSessionId({}, { sideSessionId: "from-side" })).toBe("from-side");
  });

  it("什么都没有时是 undefined（面板走空态，一次取数都不发）", () => {
    expect(resolveSessionId({})).toBeUndefined();
    expect(resolveSessionId({}, {})).toBeUndefined();
  });
});

/**
 * 侧栏入口有两条注册路径，它们都落到宿主的同一个 tab 类型注册表：
 *
 * - 宿主的 `sidebarRightTabs.register({ id, kind, ... })`（导航页与右侧栏 tab）；
 * - dsh-better-sidebar 的 `registerTab({ id, ... })`，它会给**每个** descriptor
 *   用 `kind: descriptor.id` 再注册一个原生 tab 类型。
 *
 * 宿主的规则是：同一个 kind 上不能存在两个 `extension`，第二个会直接抛
 * `tab kind "…" is already registered`，于是入口少一个。
 * 所以两条路径必须用不同的 kind，只有实现 id 保持唯一。
 */
describe("侧栏入口的两条注册路径", () => {
  it("两个 kind 互不相同，且都是带命名空间的非空字符串", () => {
    expect(HOST_TAB_KIND).not.toBe(BETTER_TAB_KIND);
    for (const kind of [HOST_TAB_KIND, BETTER_TAB_KIND]) {
      expect(kind).toMatch(/^dsh-compact-cat::[a-z]+$/);
    }
  });

  it("kind 都挂在同一个包名前缀下，实现 id 唯一", () => {
    expect(HOST_TAB_KIND.startsWith(`${TAB_ID}::`)).toBe(true);
    expect(BETTER_TAB_KIND.startsWith(`${TAB_ID}::`)).toBe(true);
  });
});
