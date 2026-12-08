/**
 * `/api/compact-cat/policies`：静态策略目录。
 *
 * 重点不是"能不能返回 200"，而是三件容易做错的事：
 * 1. 不带 `tool` 时回全表、带 `tool` 时回 `match`；
 * 2. 围栏口径与其它只读路由一致（非 GET 拒绝、跨站拒绝）——策略目录虽不含
 *    会话内容，但仍是插件自建面，不能开一个绕过围栏的缺口；
 * 3. 版本号来自 `POLICY_VERSION`，不是硬编码。
 */
import { describe, expect, it } from "vite-plus/test";
import { installRoutes, ROUTE_PREFIX } from "../../src/host/routes.js";
import { POLICIES_PATH } from "../../src/policy/catalog.js";
import { policiesRoute } from "../../src/host/policies-route.js";
import { POLICY_VERSION } from "../../src/policy/index.js";
import type { Store } from "../../src/host/store.js";

const store = {
  has: () => false,
  snapshot: () => undefined,
  detail: () => undefined,
} as unknown as Store;

function get(path: string, init?: { method?: string; headers?: Record<string, string> }): Response {
  const route = policiesRoute();
  expect(route.path).toBe(path.split("?")[0]);
  return route.answer(
    new Request(`http://127.0.0.1:55951${path}`, {
      method: init?.method ?? "GET",
      headers: init?.headers,
    }),
  );
}

async function body(path: string): Promise<any> {
  return (await get(path).json()) as any;
}

describe("策略目录路由", () => {
  it("路径挂在统一前缀下", () => {
    expect(POLICIES_PATH).toBe(`${ROUTE_PREFIX}/policies`);
  });

  it("不带 tool ⇒ 全表，版本与 POLICY_VERSION 一致", async () => {
    const payload = await body(POLICIES_PATH);
    expect(payload.version).toBe(POLICY_VERSION);
    expect(payload.policies.map((entry: any) => entry.id)).toEqual([
      "error/keep",
      "bash/placeholder",
      "noop/keep",
      "read/stale",
      "read/duplicate",
      "read/reread",
      "grep/miss",
    ]);
    // 不带 tool 时不带 match：面板据此知道自己拿到的是全表。
    expect(payload.policies.every((entry: any) => entry.match === undefined)).toBe(true);
  });

  it("带 tool ⇒ 每条都带 match，且与 tools 声明一致", async () => {
    const payload = await body(`${POLICIES_PATH}?tool=read`);
    const byId = new Map(payload.policies.map((entry: any) => [entry.id, entry]));
    expect((byId.get("read/stale") as any).match).toBe(true);
    expect((byId.get("bash/placeholder") as any).match).toBe(false);
    expect((byId.get("error/keep") as any).match).toBe(true);
    // 全表仍在："不适用"也要能被面板看到。
    expect(payload.policies.length).toBe(7);
  });

  it("tool 为空串按未提供处理", async () => {
    const payload = await body(`${POLICIES_PATH}?tool=`);
    expect(payload.policies.every((entry: any) => entry.match === undefined)).toBe(true);
  });

  it("不缓存：cache-control: no-store", () => {
    expect(get(POLICIES_PATH).headers.get("cache-control")).toBe("no-store");
  });
});

describe("围栏覆盖策略目录路由", () => {
  function registry() {
    const registered: { path: string; fetch(request: Request): Promise<Response> }[] = [];
    return {
      registered,
      host: {
        connectionFetch: {
          register(route: any) {
            registered.push(route);
            return () => {};
          },
        },
      },
    };
  }

  it("非 GET 被围栏拒绝（405）", async () => {
    const { host, registered } = registry();
    installRoutes(host as any, store, 20, undefined, [policiesRoute()]);
    const route = registered.find((entry) => entry.path === POLICIES_PATH);
    expect(route).toBeDefined();
    const response = await route!.fetch(
      new Request(`http://127.0.0.1:55951${POLICIES_PATH}`, { method: "POST" }),
    );
    expect(response.status).toBe(405);
  });

  it("跨站请求被围栏拒绝（403）", async () => {
    const { host, registered } = registry();
    installRoutes(host as any, store, 20, undefined, [policiesRoute()]);
    const route = registered.find((entry) => entry.path === POLICIES_PATH);
    const response = await route!.fetch(
      new Request(`http://127.0.0.1:55951${POLICIES_PATH}`, {
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(response.status).toBe(403);
  });
});
