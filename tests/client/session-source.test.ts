import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

/**
 * 侧栏 tab 的会话 id 来自 slot 的**会话作用域 standard props**（`props.sessionId`），
 * 不在 `props.tab` 记录里——宿主把 tab 记录与会话分开存放
 * （`store.bySession[sessionId].layout.tabs[tabId]`），`tab` 里没有 sessionId。
 *
 * 早期 `viewOf` 只读 `tab.sessionId` / `sideSessionId`，二者都拿不到，结果
 * `sessionId === undefined`，面板直接走空态、一次取数都不发，表现为打开后一片空白。
 */
const source = readFileSync(new URL("../../src/client/index.tsx", import.meta.url), "utf8");

describe("侧栏 tab 的会话来源", () => {
  it("从 slot 直接注入的 props.sessionId 取，而不是只读 useTabInfo 的返回", () => {
    const body = /function viewOf[\s\S]*?\n}/.exec(source)?.[0] ?? "";
    // useTabInfo() 返回的是 tab 记录（没有 sessionId），会话 id 在 slot props 上。
    expect(body).toMatch(/props\.sessionId\s*\?\?/);
  });

  it("保留 tab 记录与直接注入作为回退", () => {
    const body = /function viewOf[\s\S]*?\n}/.exec(source)?.[0] ?? "";
    expect(body).toMatch(/tab\?\.sessionId/);
    expect(body).toMatch(/sideSessionId/);
  });

  it("TabInfo 声明了 standard props 的 sessionId", () => {
    expect(source).toMatch(/interface TabInfo \{[\s\S]*?\bsessionId\?: string;/);
  });
});
