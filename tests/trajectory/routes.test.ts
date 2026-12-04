import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import {
  createRoutes,
  DETAIL_PATH,
  LIST_PATH,
  installRoutes,
  type RouteHost,
} from "../../src/host/routes.js";
import { createStore } from "../../src/host/store.js";

const fixture = fileURLToPath(new URL("../fixtures/session-mini.jsonl", import.meta.url));

function session() {
  const events = readFileSync(fixture, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { type: string });
  return { snapshotEvents: () => events.filter((event) => event.type !== "session") };
}

function host() {
  const content = session();
  return {
    sessions: { get: (id: string) => (id === "s1" ? content : undefined) },
  };
}

function store() {
  return createStore(host(), { recentTurns: 20 });
}

function get(path: string): Response {
  const route = createRoutes(store(), 20).find((item) => item.path === path);
  if (route === undefined) throw new Error(`route ${path} missing`);
  return route.answer(new Request(`http://localhost${path}?session=s1`));
}

describe("只读轨迹路由", () => {
  it("列表返回上下文树，并带上会话 id", async () => {
    const response = get(LIST_PATH);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      session: { id: string };
      turns: unknown[];
      stats: { calls: number };
    };
    expect(body.session.id).toBe("s1");
    expect(body.turns.length).toBe(3);
    expect(body.stats.calls).toBe(11);
  });

  it("缺少会话返回 400，未知会话返回 404", () => {
    const routes = createRoutes(store(), 20);
    const list = routes[0]!;
    expect(list.answer(new Request(`http://localhost${LIST_PATH}`)).status).toBe(400);
    expect(list.answer(new Request(`http://localhost${LIST_PATH}?session=nope`)).status).toBe(404);
  });

  it("详情按 seq 取原文，非法参数返回 400", async () => {
    const routes = createRoutes(store(), 20);
    const detail = routes[1]!;
    expect(detail.path).toBe(DETAIL_PATH);
    const ok = detail.answer(new Request(`http://localhost${DETAIL_PATH}?session=s1&seq=20`));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      arguments?: string;
      result?: string;
      tokens: { input: number };
    };
    expect(body.arguments).toContain("grep");
    expect(body.tokens.input).toBeGreaterThan(0);
    expect(
      detail.answer(new Request(`http://localhost${DETAIL_PATH}?session=s1&seq=x`)).status,
    ).toBe(400);
    expect(
      detail.answer(new Request(`http://localhost${DETAIL_PATH}?session=s1&seq=99999`)).status,
    ).toBe(404);
  });

  it("turns 参数限制首屏轮数", async () => {
    const route = createRoutes(store(), 20)[0]!;
    const body = (await route
      .answer(new Request(`http://localhost${LIST_PATH}?session=s1&turns=1`))
      .json()) as {
      turns: { turn: number }[];
      earlierTurns: number;
    };
    expect(body.turns.map((turn) => turn.turn)).toEqual([3]);
    expect(body.earlierTurns).toBe(2);
  });
});

describe("宿主服务访问", () => {
  it("没有 inject 声明的服务用 get 读，不能用访问器", async () => {
    const { hostFaces } = await import("../../src/host/adapter.js");
    const guarded = {
      get: (name: string) => (name === "webServer" ? { register: () => () => {} } : undefined),
      config: (name: string) => {
        throw new Error(`cannot get property "${name}" without inject`);
      },
    };
    expect(
      hostFaces({
        get: guarded.get,
        get webServer(): unknown {
          return guarded.config("webServer");
        },
      }),
    ).toEqual({ webServer: true, connection: false });
  });
});

describe("路由注册", () => {
  it("有 connection.fetch 时注册成宿主的精确 Fetch 路由", async () => {
    const registered: {
      path: string;
      methods: readonly string[];
      fetch(request: Request): Promise<Response>;
    }[] = [];
    const dispose = installRoutes(
      {
        connectionFetch: {
          register: (route) => {
            registered.push(route);
            return () => {};
          },
        },
      },
      store(),
      20,
    );
    expect(registered.map((route) => route.path).sort()).toEqual([DETAIL_PATH, LIST_PATH].sort());
    expect(registered[0]!.methods).toEqual(["GET", "HEAD"]);
    const route = registered.find((item) => item.path === LIST_PATH)!;
    const response = await route.fetch(new Request(`http://localhost${LIST_PATH}?session=s1`));
    expect(response.status).toBe(200);
    expect(typeof dispose).toBe("function");
  });

  it("拒绝跨站 Origin 与非只读方法", async () => {
    const registered: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }[] =
      [];
    const result = installRoutes(
      {
        webServer: {
          register: (route) => {
            registered.push(route as never);
            return () => {};
          },
        },
      },
      store(),
      20,
    );
    expect(typeof result).toBe("function");
    expect(registered.map((route) => route.path).sort()).toEqual([DETAIL_PATH, LIST_PATH].sort());
    const write = (req: unknown): Promise<number> =>
      new Promise((resolve) => {
        let status = 0;
        void registered[0]!.handler(req, {
          writeHead: (code: number) => {
            status = code;
          },
          end: () => resolve(status),
        });
      });
    expect(await write({ method: "POST", url: `${LIST_PATH}?session=s1`, headers: {} })).toBe(405);
    const base = {};
    expect(
      await write({
        ...base,
        method: "GET",
        url: `${LIST_PATH}?session=s1`,
        headers: { host: "localhost:1", origin: "https://evil" },
      }),
    ).toBe(403);
    // 非回环 Host（DNS rebinding）同样拒绝
    expect(
      await write({
        ...base,
        method: "GET",
        url: `${LIST_PATH}?session=s1`,
        headers: { host: "evil.example" },
      }),
    ).toBe(403);
    expect(
      await write({
        ...base,
        method: "GET",
        url: `${LIST_PATH}?session=s1`,
        headers: { host: "localhost:1" },
      }),
    ).toBe(200);
    // 宿主有连接服务时以它的认证结论为准：未登录的浏览器请求不能拿到数据。
    const registeredAuth: unknown[] = [];
    installRoutes(
      {
        webServer: {
          register: (route) => {
            registeredAuth.push(route);
            return () => {};
          },
        },
        connection: { requestRejection: () => 401 },
      },
      store(),
      20,
    );
    const denied = await new Promise<number>((resolve) => {
      void (
        registeredAuth[0] as { handler: (req: unknown, res: unknown) => Promise<void> }
      ).handler(
        {
          method: "GET",
          url: `/api/compact-cat/trajectory?session=s1`,
          headers: { host: "localhost:1" },
        },
        { writeHead: (code: number) => resolve(code), end: () => {} },
      );
    });
    expect(denied).toBe(401);
  });

  it("没有 webServer 与 connection 时不向任何注册表注册路径，disposer 可调用", () => {
    // 两个注册表都装上探针：只要 installRoutes 真的注册过路径，探针就会留下痕迹。
    const registered: string[] = [];
    const registry = {
      register: (route: { path: string }) => {
        registered.push(route.path);
        return () => {
          registered.splice(registered.indexOf(route.path), 1);
        };
      },
    };
    const dispose = installRoutes({}, store(), 20);
    expect(typeof dispose).toBe("function");
    expect(registered).toEqual([]);
    expect(() => dispose()).not.toThrow();
    expect(registered).toEqual([]);
    // 反证：探针本身是有效的——真的注册时会留下路径。
    const installed = installRoutes({ webServer: registry }, store(), 20);
    expect(registered.sort()).toEqual([DETAIL_PATH, LIST_PATH].sort());
    installed();
    expect(registered).toEqual([]);
  });

  it("dispose 后注册表里不再有我们的路径", () => {
    const registered = new Map<string, unknown>();
    const registry = {
      register: (route: { path: string }) => {
        registered.set(route.path, route);
        return () => {
          registered.delete(route.path);
        };
      },
    };
    const dispose = installRoutes({ webServer: registry, connectionFetch: registry }, store(), 20);
    expect([...registered.keys()].sort()).toEqual([DETAIL_PATH, LIST_PATH].sort());
    dispose();
    expect([...registered.keys()]).toEqual([]);
  });

  it("handler 收到绝对形式的 url 或 requestRejection 抛错时回 500 且不抛", async () => {
    const registered: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }[] =
      [];
    const call = async (host: RouteHost, req: unknown): Promise<number> => {
      installRoutes(
        {
          webServer: {
            register: (route) => {
              registered.push(route as never);
              return () => {};
            },
          },
          ...host,
        },
        store(),
        20,
      );
      const handler = registered[registered.length - 1]!.handler;
      return await new Promise<number>((resolve, reject) => {
        let status = 0;
        try {
          void handler(req, {
            writeHead: (code: number) => {
              status = code;
            },
            end: () => resolve(status),
          });
        } catch (error) {
          reject(error);
        }
      });
    };
    // 绝对形式的 req.url：new Request 拼接会得到非法 URL。
    expect(
      await call({}, { method: "GET", url: "http://evil/x", headers: { host: "localhost:1" } }),
    ).toBe(500);
    // 宿主鉴权自己抛错：同样不能让请求挂起。
    expect(
      await call(
        {
          connection: {
            requestRejection: () => {
              throw new Error("rejection blew up");
            },
          },
        },
        { method: "GET", url: `${LIST_PATH}?session=s1`, headers: { host: "localhost:1" } },
      ),
    ).toBe(500);
  });

  it("fetch 路径同样过围栏：非回环 Host 与跨站 Origin 一律 403", async () => {
    const registered: { path: string; fetch(request: Request): Promise<Response> }[] = [];
    installRoutes(
      {
        connectionFetch: {
          register: (route) => {
            registered.push(route as never);
            return () => {};
          },
        },
      },
      store(),
      20,
    );
    const route = registered.find((item) => item.path === LIST_PATH)!;
    const denied = async (init: RequestInit): Promise<number> =>
      (await route.fetch(new Request(`http://localhost${LIST_PATH}?session=s1`, init))).status;
    // 浏览器禁止改 Host，所以用 url 里的 authority 表达非回环 Host。
    const evilHost = await route.fetch(
      new Request(`http://evil.example${LIST_PATH}?session=s1`, { headers: { host: "evil.example" } }),
    );
    expect(evilHost.status).toBe(403);
    expect(await denied({ method: "POST" })).toBe(405);
    expect(await denied({ headers: { origin: "https://evil" } })).toBe(403);
    expect(await denied({ headers: { "sec-fetch-site": "cross-site" } })).toBe(403);
    expect(await denied({})).toBe(200);
  });

  it("非法整数参数按未提供处理（不做宽松解析）", async () => {
    const route = createRoutes(store(), 20)[0]!;
    const turns = async (query: string): Promise<number> =>
      (
        (await route
          .answer(new Request(`http://localhost${LIST_PATH}?session=s1${query}`))
          .json()) as { turns: unknown[] }
      ).turns.length;
    // 默认 20 轮：全部 3 轮都返回；turns=1 只回 1 轮。
    expect(await turns("")).toBe(3);
    expect(await turns("&turns=1")).toBe(1);
    // turns=12abc 必须退回默认值，不能被 parseInt 解析成 12。
    expect(await turns("&turns=12abc")).toBe(3);
    const detail = createRoutes(store(), 20)[1]!;
    for (const seq of ["12abc", "1.5", "-1", "", " "]) {
      expect(
        detail.answer(
          new Request(`http://localhost${DETAIL_PATH}?session=s1&seq=${encodeURIComponent(seq)}`),
        ).status,
      ).toBe(400);
    }
  });

  it("未知会话回 404 时写一条诊断，区分“路由未注册”与“会话未就绪”", async () => {
    const { setTraceSink } = await import("../../src/host/routes.js");
    const lines: string[] = [];
    const restore = setTraceSink((message) => {
      lines.push(message);
    });
    try {
      const route = createRoutes(store(), 20)[0]!;
      const response = route.answer(new Request(`http://localhost${LIST_PATH}?session=nope`));
      expect(response.status).toBe(404);
      // 浏览器侧把 404 当暂态重试；真要排查时必须能从 diag 里看出是会话还没进会话表。
      expect(lines.join("\n")).toContain("nope");
      expect(lines.join("\n")).toContain("404");
    } finally {
      restore();
    }
  });

  it("取数抛错时返回 500，并把原因写进诊断通道", async () => {    const { setTraceSink } = await import("../../src/host/routes.js");
    const lines: string[] = [];
    const restore = setTraceSink((message) => {
      lines.push(message);
    });
    try {
      const broken = {
        has: () => true,
        snapshot: () => {
          throw new Error("projection blew up");
        },
        detail: () => undefined,
      };
      const route = createRoutes(broken, 20)[0]!;
      const response = route.answer(new Request(`http://localhost${LIST_PATH}?session=s1`));
      expect(response.status).toBe(500);
      // 只回 internal 而不留线索，会让现场只能看到“500”两个词。
      expect(lines.join("\n")).toContain("projection blew up");
    } finally {
      // 还原到原来的通道，避免污染并行用例。
      restore();
    }
  });
});
