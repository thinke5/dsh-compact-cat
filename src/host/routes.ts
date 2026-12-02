/**
 * 只读 HTTP 路由：`/api/compact-cat/trajectory` 返回上下文树，`/api/compact-cat/detail` 返回单条原文。
 *
 * 鉴权：不另起一套登录。宿主有 connection 服务时用它的信任校验（`requestRejection`）；
 * 没有时退回同等口径的围栏——只允许 GET/HEAD，且请求的 Origin 必须与本服务同源。
 * 两条路由都不修改任何会话状态。
 */
import type { Store } from "./store.js";

export const ROUTE_PREFIX = "/api/compact-cat";
export const LIST_PATH = `${ROUTE_PREFIX}/trajectory`;
export const DETAIL_PATH = `${ROUTE_PREFIX}/detail`;
/** 诊断：进程内的装配日志，不涉及会话内容。 */
export const DIAG_PATH = `${ROUTE_PREFIX}/diag`;

/** 路由要读的最小宿主面。 */
export interface RouteHost {
  /** koa 风格的 HTTP 服务；注册返回清理函数。 */
  webServer?: { register(route: WebRoute): () => void };
  /**
   * 宿主连接服务提供的精确 Fetch 路由（`/api/**` 由它独占）：
   * 鉴权由连接服务完成，到达这里的请求一定是已认证的 owner。
   */
  connectionFetch?: { register(route: FetchRoute): () => unknown };
  /**
   * 宿主连接服务：`/api` 前缀由它独占，浏览器打开页面时换来的会话 cookie
   * 只对它那套校验有效，所以这里用它的 `requestRejection` 做鉴权。
   */
  connection?: { requestRejection?(request: NodeRequest): number | undefined };
}

/** connection.fetch 的一条精确路由。 */
export interface FetchRoute {
  path: string;
  methods: readonly string[];
  requestBody: "none" | "buffered" | "stream";
  fetch(request: Request): Promise<Response>;
}

interface WebRoute {
  kind: "exact" | "prefix";
  path: string;
  handler(req: NodeRequest, res: NodeResponse): void | Promise<void>;
}

interface NodeRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
}

interface NodeResponse {
  writeHead(status: number, headers?: Record<string, string>): void;
  end(body?: string): void;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function header(request: NodeRequest, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === "string" ? value : undefined;
}

function hostOf(request: NodeRequest): string | undefined {
  return header(request, "host");
}

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\])(:\d+)?$/i;

/** Host 必须是回环地址：防 DNS rebinding，只允许本机页面读取。 */
function loopbackHost(request: NodeRequest): boolean {
  const value = hostOf(request);
  return value !== undefined && LOOPBACK.test(value);
}

/** 同源判断：Origin 的协议与 Host 必须和请求自身的 Host 一致。 */
function sameOrigin(request: NodeRequest): boolean {
  const origin = header(request, "origin");
  if (origin === undefined) return true;
  const value = hostOf(request);
  return value !== undefined && (origin === `http://${value}` || origin === `https://${value}`);
}

/**
 * 围栏：只读方法、回环 Host、同源 Origin，拒绝浏览器标记的跨站请求。
 * 宿主有 connection 服务时，它才是浏览器登录 cookie 的权威：认证失败就拒绝。
 */
function fence(request: NodeRequest, host: RouteHost): number | undefined {
  if (request.method !== "GET" && request.method !== "HEAD") return 405;
  if (!loopbackHost(request)) return 403;
  if (header(request, "sec-fetch-site") === "cross-site") return 403;
  if (!sameOrigin(request)) return 403;
  const connection = host.connection;
  if (typeof connection?.requestRejection === "function") {
    const rejection = connection.requestRejection.call(connection, request);
    if (rejection !== undefined) return rejection;
  }
  return undefined;
}

function sessionOf(request: Request): string | undefined {
  const value = new URL(request.url).searchParams.get("session");
  return value !== null && value.length > 0 ? value : undefined;
}

function recentTurnsOf(request: Request, fallback: number): number {
  const raw = new URL(request.url).searchParams.get("turns");
  const parsed = raw === null ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, 500);
}

/**
 * 取数抛错时改回 500，并把原因记进诊断通道。
 *
 * 只回 `{ error: "internal" }` 会让现场只看到一个 500，投影层为什么失败、
 * 是哪个事件形状不认识，全都无从下手；诊断日志本来就是为了这个建的。
 */
function guarded<T>(label: string, read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    traceSink?.(`${label} 失败：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function createRoutes(
  store: Store,
  recentTurns: number,
): { path: string; answer(request: Request): Response }[] {
  return [
    {
      path: LIST_PATH,
      answer(request) {
        const sessionId = sessionOf(request);
        if (sessionId === undefined) return json(400, { error: "missing session" });
        const turns = recentTurnsOf(request, recentTurns);
        if (!store.has(sessionId)) return json(404, { error: "session not found" });
        const snapshot = guarded(`轨迹投影 session=${sessionId} turns=${turns}`, () =>
          store.snapshot(sessionId, turns),
        );
        if (snapshot === undefined) return json(500, { error: "internal" });
        return json(200, snapshot);
      },
    },
    {
      path: DETAIL_PATH,
      answer(request) {
        const url = new URL(request.url);
        const sessionId = sessionOf(request);
        const seq = Number.parseInt(url.searchParams.get("seq") ?? "", 10);
        if (sessionId === undefined || !Number.isFinite(seq) || seq < 0) {
          return json(400, { error: "missing session or seq" });
        }
        const sub = url.searchParams.get("sub");
        const detail = store.detail(
          sessionId,
          seq,
          sub === null || sub.length === 0 ? undefined : sub,
        );
        if (detail === undefined) return json(404, { error: "event not found" });
        return json(200, detail);
      },
    },
  ];
}

/** 把一条路由包装成 webServer 的处理函数：先过围栏，再写回 Fetch 响应。 */
function handlerOf(
  host: RouteHost,
  route: { answer(request: Request): Response },
): WebRoute["handler"] {
  return (req, res) => {
    const request = new Request(`http://${hostOf(req) ?? "localhost"}${req.url ?? "/"}`, {
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers: Object.fromEntries(
        Object.entries(req.headers).flatMap(([key, value]) =>
          typeof value === "string" ? [[key, value]] : [],
        ),
      ),
    });
    const rejection = fence(req, host);
    let response: Response;
    try {
      response =
        rejection === undefined ? route.answer(request) : json(rejection, { error: "rejected" });
    } catch {
      // 读会话失败不能挂起请求：返回 500，错误细节留给日志。
      response = json(500, { error: "internal" });
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    void response.text().then(
      (body) => {
        res.writeHead(response.status, headers);
        res.end(req.method === "HEAD" ? undefined : body);
      },
      () => {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "internal" }));
      },
    );
  };
}

/**
 * 注册全部路由并返回清理函数。
 *
 * 首选 `connection.fetch`：浏览器的 `/api/**` 请求由连接服务鉴权并分发，精确 Fetch 路由
 * 会被直接命中；`webServer` 上的同名路径虽然也注册了，但会被连接服务的 `/api` 前缀
 * 抢先接手，只能作为非 Web 组合（例如 headless）的兜底。
 */
/** 诊断写入通道：由入口注入（写 DSH 目录下的 diag.log）。 */
export let traceSink: ((message: string) => void) | undefined;

export function setTraceSink(sink: (message: string) => void): void {
  traceSink = sink;
}

/**
 * 从 webServer 的路由表回查一条路径：宿主把表放在私有字段里，这里只读探测。
 * 返回 `hit`/`miss`/`unreadable`，用于确认注册是否落在真正分发请求的那个实例上。
 */
export function probeRoute(server: any, path: string): string {
  try {
    const exact = server?.exact;
    if (exact instanceof Map) return exact.has(path) ? "hit" : "miss";
    const prefix = server?.prefixes;
    if (prefix instanceof Map) return prefix.has(path) ? "hit(prefix)" : "miss";
  } catch {
    // 落到下面返回不可读。
  }
  return "unreadable";
}

export function installRoutes(
  host: RouteHost,
  store: Store,
  recentTurns: number,
  logger?: { info?(message: string): void; warn?(message: string): void },
  extra: { path: string; answer(request: Request): Response }[] = [],
): () => void {
  const disposers: (() => void)[] = [];
  const all = [...createRoutes(store, recentTurns), ...extra];
  const fetchRegistry = host.connectionFetch;
  logger?.info?.(
    `[compact-cat] 注册入口 fetch=${typeof fetchRegistry?.register} webServer=${typeof host.webServer?.register}`,
  );
  // 插件自己的落盘日志也跟着记一份：宿主的 logger 在图形启动里看不到。
  const trace = (message: string): void => {
    try {
      traceSink?.(message);
    } catch {
      // 诊断写入失败不影响注册。
    }
  };
  trace(
    `注册入口 fetch=${typeof fetchRegistry?.register} webServer=${typeof host.webServer?.register}`,
  );
  if (fetchRegistry !== undefined && typeof fetchRegistry.register === "function") {
    for (const route of all) {
      try {
        const dispose = fetchRegistry.register({
          path: route.path,
          methods: ["GET", "HEAD"],
          requestBody: "none",
          fetch: async (request) => route.answer(request),
        });
        disposers.push(() => void dispose());
        logger?.info?.(`[compact-cat] fetch 路由已注册 ${route.path}`);
        trace(`fetch 路由已注册 ${route.path}`);
      } catch (error) {
        logger?.warn?.(`[compact-cat] fetch 路由注册失败 ${route.path} ${String(error)}`);
        trace(`fetch 路由注册失败 ${route.path} ${String(error)}`);
      }
    }
  }
  // 兜底：精确 Fetch 路由没被分发时，webServer 上的同名路径仍是最后的入口。
  const server = host.webServer;
  if (server !== undefined && typeof server.register === "function") {
    for (const route of all) {
      try {
        const dispose = server.register({
          kind: "exact",
          path: route.path,
          handler: handlerOf(host, route),
        });
        disposers.push(dispose);
        trace(`webServer 路由已注册 ${route.path}`);
      } catch (error) {
        trace(`webServer 路由注册失败 ${route.path} ${String(error)}`);
      }
    }
  }
  return () => disposeAll(disposers);
}

function disposeAll(disposers: (() => void)[]): void {
  for (const dispose of disposers) {
    try {
      dispose();
    } catch {
      // 清理失败不应阻止卸载。
    }
  }
}
