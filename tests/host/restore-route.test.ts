/**
 * 恢复写路由与客户端请求。
 *
 * 写路由的围栏与只读**不是同一套**：只读对非 GET/HEAD 直接 405，
 * 写路由要 POST + 强制同源 Origin + sec-fetch-site + 自定义头 + 幂等键 + 限流。
 */
import { describe, expect, it } from "vite-plus/test";
import { createRestoreRoute, type RestoreRouteHost } from "../../src/host/restore-route.js";
import { idempotencyKey, requestRestore } from "../../src/client/restore.js";
import { HttpError } from "../../src/client/failure.js";

interface Recorded {
  sessionId: string;
  marker: unknown;
}

function hostOf(over: Partial<RestoreRouteHost> = {}): {
  host: RestoreRouteHost;
  started: Recorded[];
} {
  const started: Recorded[] = [];
  return {
    started,
    host: {
      startMarkerTurn: (sessionId, marker) => {
        started.push({ sessionId, marker });
        return true;
      },
      trace: () => {},
      ...over,
    },
  };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:50455/api/compact-cat/restore", {
    method: "POST",
    headers: {
      host: "127.0.0.1:50455",
      origin: "http://127.0.0.1:50455",
      "sec-fetch-site": "same-origin",
      "x-compact-cat-restore": "1",
      "idempotency-key": "key-1",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("恢复写路由", () => {
  it("合法请求开启 marker turn（202）", async () => {
    const { host, started } = hostOf();
    const route = createRestoreRoute(host);
    const response = await route.fetch(post({ session: "s1", handle: "cc:s1:42" }));
    expect(response.status).toBe(202);
    expect(started.length).toBe(1);
    expect(started[0]?.sessionId).toBe("s1");
  });

  it("marker 消息带非 plugin 的 source.kind", async () => {
    const { host, started } = hostOf();
    await createRestoreRoute(host).fetch(post({ session: "s1", handle: "cc:s1:42" }));
    const marker = started[0]?.marker as { source?: { kind?: string } };
    expect(marker.source?.kind).toBe("agent-message");
    expect(marker.source?.kind).not.toBe("plugin");
  });

  it("非 POST ⇒ 405", async () => {
    const { host } = hostOf();
    const route = createRestoreRoute(host);
    const request = new Request("http://127.0.0.1:50455/api/compact-cat/restore", { method: "GET" });
    expect((await route.fetch(request)).status).toBe(405);
  });

  it("Origin 缺失 ⇒ 403", async () => {
    const { host } = hostOf();
    const request = post({ session: "s1", handle: "h" });
    request.headers.delete("origin");
    expect((await createRestoreRoute(host).fetch(request)).status).toBe(403);
  });

  it("跨站 sec-fetch-site ⇒ 403", async () => {
    const { host } = hostOf();
    const request = post({ session: "s1", handle: "h" }, { "sec-fetch-site": "cross-site" });
    expect((await createRestoreRoute(host).fetch(request)).status).toBe(403);
  });

  it("缺自定义头 ⇒ 403（防简单请求 CSRF）", async () => {
    const { host } = hostOf();
    const request = post({ session: "s1", handle: "h" });
    request.headers.delete("x-compact-cat-restore");
    expect((await createRestoreRoute(host).fetch(request)).status).toBe(403);
  });

  it("缺幂等键 ⇒ 400", async () => {
    const { host } = hostOf();
    const request = post({ session: "s1", handle: "h" });
    request.headers.delete("idempotency-key");
    expect((await createRestoreRoute(host).fetch(request)).status).toBe(400);
  });

  it("缺 session / handle ⇒ 400", async () => {
    const { host } = hostOf();
    const route = createRestoreRoute(host);
    expect((await route.fetch(post({ handle: "h" }))).status).toBe(400);
    expect((await route.fetch(post({ session: "s1" }))).status).toBe(400);
  });

  it("请求体不是 JSON ⇒ 400", async () => {
    const { host } = hostOf();
    const request = new Request("http://127.0.0.1:50455/api/compact-cat/restore", {
      method: "POST",
      headers: {
        host: "127.0.0.1:50455",
        origin: "http://127.0.0.1:50455",
        "sec-fetch-site": "same-origin",
        "x-compact-cat-restore": "1",
        "idempotency-key": "key-1",
      },
      body: "{ not json",
    });
    expect((await createRestoreRoute(host).fetch(request)).status).toBe(400);
  });

  it("同一幂等键重复提交只执行一次", async () => {
    const { host, started } = hostOf();
    const route = createRestoreRoute(host);
    await route.fetch(post({ session: "s1", handle: "h" }));
    await route.fetch(post({ session: "s1", handle: "h" }));
    expect(started.length).toBe(1);
  });

  it("宿主鉴权拒绝 ⇒ 透传状态码", async () => {
    const { host } = hostOf({ connection: { requestRejection: () => 401 } });
    expect((await createRestoreRoute(host).fetch(post({ session: "s1", handle: "h" }))).status).toBe(401);
  });

  it("无法开启 marker turn ⇒ 409", async () => {
    const { host } = hostOf({ startMarkerTurn: () => false });
    expect((await createRestoreRoute(host).fetch(post({ session: "s1", handle: "h" }))).status).toBe(409);
  });

  it("超过速率限制 ⇒ 429", async () => {
    const { host } = hostOf();
    const route = createRestoreRoute(host);
    for (let index = 0; index < 6; index += 1) {
      await route.fetch(post({ session: "s1", handle: "h" }, { "idempotency-key": `k${index}` }));
    }
    const response = await route.fetch(post({ session: "s1", handle: "h" }, { "idempotency-key": "k9" }));
    expect(response.status).toBe(429);
  });

  it("body 过大 ⇒ 413", async () => {
    const { host } = hostOf();
    const request = post({ session: "s1", handle: "h" }, { "content-length": String(1024 * 1024) });
    expect((await createRestoreRoute(host).fetch(request)).status).toBe(413);
  });

  it("路由声明 POST + buffered", () => {
    const { host } = hostOf();
    const route = createRestoreRoute(host);
    expect(route.methods).toEqual(["POST"]);
    expect(route.requestBody).toBe("buffered");
  });
});

describe("客户端恢复请求", () => {
  it("幂等键含句柄与 nonce", () => {
    expect(idempotencyKey("cc:s1:42", 7)).toBe("restore:cc:s1:42:7");
  });

  it("发出 POST + 自定义头 + 幂等键", async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ accepted: true }), { status: 202 });
    }) as never;
    const answer = await requestRestore(fetchImpl, "s1", "cc:s1:42", 7);
    expect(answer.accepted).toBe(true);
    expect(seen?.init?.method).toBe("POST");
    const headers = seen?.init?.headers as Record<string, string>;
    expect(headers["x-compact-cat-restore"]).toBe("1");
    expect(headers["idempotency-key"]).toBe("restore:cc:s1:42:7");
    expect(JSON.stringify(seen?.init?.body)).toContain("cc:s1:42");
  });

  it("非 2xx 抛 HttpError", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 403 })) as never;
    await expect(requestRestore(fetchImpl, "s1", "h", 1)).rejects.toBeInstanceOf(HttpError);
  });

  it("响应不是对象 ⇒ accepted false", async () => {
    const fetchImpl = (async () => new Response("null", { status: 200 })) as never;
    expect((await requestRestore(fetchImpl, "s1", "h", 1)).accepted).toBe(false);
  });

  it("accepted 非 true ⇒ false", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ accepted: "yes" }), { status: 200 })) as never;
    expect((await requestRestore(fetchImpl, "s1", "h", 1)).accepted).toBe(false);
  });
});
