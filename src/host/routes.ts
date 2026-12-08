/**
 * 只读 HTTP 路由：`/api/compact-cat/trajectory` 返回上下文树，`/api/compact-cat/detail` 返回单条原文。
 *
 * 鉴权：不另起一套登录。宿主有 connection 服务时用它的信任校验（`requestRejection`）；
 * 没有时退回同等口径的围栏——只允许 GET/HEAD、Host 必须是回环、Origin 必须同源、
 * 拒绝浏览器标记的跨站请求。两条注册面（webServer 与 connection.fetch）共用同一套围栏。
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
   * 宿主连接服务提供的精确 Fetch 路由（`/api/**` 由它独占）。
   * 到达这里的请求已经过连接服务鉴权，但诊断日志里带会话 id，
   * 所以仍然要过围栏里与鉴权无关的那部分（只读方法、回环 Host、同源 Origin）。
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

/** 诊断写入通道：由入口注入（写 DSH 目录下的 diag.log）。 */
export let traceSink: ((message: string) => void) | undefined;

/**
 * 替换诊断写入通道，返回还原函数。
 *
 * 模块级全局只能有一个通道，所以测试用完必须还原，否则会污染并行用例。
 */
export function setTraceSink(sink: ((message: string) => void) | undefined): () => void {
  const previous = traceSink;
  traceSink = sink;
  return () => {
    traceSink = previous;
  };
}

function trace(message: string): void {
  try {
    traceSink?.(message);
  } catch {
    // 诊断写入失败不影响主流程。
  }
}

/** 往当前诊断通道写一条消息（其它模块共用同一个通道，不另起一套）。 */
export function writeTrace(message: string): void {
  trace(message);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\])(:\d+)?$/i;

/**
 * 围栏的输入：webServer 给的是 Node 风格请求，connection.fetch 给的是 `Request`。
 * 统一成「方法 + 小写头 + 原始 url」后再判定，两条注册面走同一套规则。
 */
interface FenceInput {
  method?: string;
  headers: Record<string, string | undefined>;
  url?: string;
}

function toFenceInput(request: NodeRequest | Request): FenceInput {
  if (typeof (request as Request).headers?.forEach === "function") {
    const headers: Record<string, string | undefined> = {};
    (request as Request).headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return { method: (request as Request).method, headers, url: (request as Request).url };
  }
  const node = request as NodeRequest;
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(node.headers ?? {})) {
    if (typeof value === "string") headers[key.toLowerCase()] = value;
  }
  return { method: node.method, headers, url: node.url };
}

/** Host 头缺失时（Fetch 请求不保证带 Host）退回 url 里的 authority。 */
function hostOf(input: FenceInput): string | undefined {
  const value = input.headers["host"];
  if (value !== undefined) return value;
  if (input.url === undefined) return undefined;
  try {
    return new URL(input.url).host;
  } catch {
    return undefined;
  }
}

/** Host 必须是回环地址：防 DNS rebinding，只允许本机页面读取。 */
function loopbackHost(input: FenceInput): boolean {
  const value = hostOf(input);
  return value !== undefined && LOOPBACK.test(value);
}

/** 同源判断：Origin 的协议与 Host 必须和请求自身的 Host 一致。 */
function sameOrigin(input: FenceInput): boolean {
  const origin = input.headers["origin"];
  if (origin === undefined) return true;
  const value = hostOf(input);
  return value !== undefined && (origin === `http://${value}` || origin === `https://${value}`);
}

/**
 * 围栏：只读方法、回环 Host、同源 Origin，拒绝浏览器标记的跨站请求。
 * 宿主有 connection 服务时，它才是浏览器登录 cookie 的权威：认证失败就拒绝。
 *
 * 返回拒绝状态码；`undefined` 表示放行。判定本身可能抛错（`requestRejection` 抛错），
 * 由调用方负责兜底成 500。
 */
function fence(request: NodeRequest | Request, host: RouteHost): number | undefined {
  const input = toFenceInput(request);
  if (input.method !== "GET" && input.method !== "HEAD") return 405;
  if (!loopbackHost(input)) return 403;
  if (input.headers["sec-fetch-site"] === "cross-site") return 403;
  if (!sameOrigin(input)) return 403;
  const connection = host.connection;
  if (typeof connection?.requestRejection === "function") {
    const rejection = connection.requestRejection.call(connection, request as NodeRequest);
    if (rejection !== undefined) return rejection;
  }
  return undefined;
}

/** 严格非负整数解析：`12abc` 这类宽松解析必须按“未提供”处理。 */
function integerParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function sessionOf(url: URL): string | undefined {
  const value = url.searchParams.get("session");
  return value !== null && value.length > 0 ? value : undefined;
}

function recentTurnsOf(url: URL, fallback: number): number {
  const parsed = integerParam(url, "turns");
  if (parsed === undefined || parsed <= 0) return fallback;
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
    trace(`${label} 失败：${error instanceof Error ? error.message : String(error)}`);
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
        const url = new URL(request.url);
        const sessionId = sessionOf(url);
        if (sessionId === undefined) return json(400, { error: "missing session" });
        const turns = recentTurnsOf(url, recentTurns);
        if (!store.has(sessionId)) {
          // 浏览器把 404 当暂态重试（重启后路由/会话都可能还没就绪），所以这里必须留痕：
          // 没有这条日志就分不清“路由压根没注册”和“会话还没进宿主会话表”。
          trace(`轨迹 404：会话不在宿主会话表里 session=${sessionId} turns=${turns}`);
          return json(404, { error: "session not found" });
        }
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
        const sessionId = sessionOf(url);
        const seq = integerParam(url, "seq");
        if (sessionId === undefined || seq === undefined) {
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
  route: { path: string; answer(request: Request): Response },
): WebRoute["handler"] {
  return (req, res) => {
    let response: Response;
    try {
      // URL 构造与围栏判定都可能抛错（绝对形式的 req.url、非法 Host 字符、
      // requestRejection 自身抛错）。它们必须在同一个 try 里，否则异常逃出 handler，
      // 请求会一直挂起没有响应。
      const request = new Request(`http://${hostOf(toFenceInput(req)) ?? "localhost"}${req.url ?? "/"}`, {
        method: req.method === "HEAD" ? "HEAD" : "GET",
        headers: Object.fromEntries(
          Object.entries(req.headers).flatMap(([key, value]) =>
            typeof value === "string" ? [[key, value]] : [],
          ),
        ),
      });
      const rejection = fence(req, host);
      response =
        rejection === undefined ? route.answer(request) : json(rejection, { error: "rejected" });
    } catch (error) {
      // 读会话失败不能挂起请求：返回 500，错误细节留给日志。
      trace(`请求处理失败 ${route.path}：${error instanceof Error ? error.message : String(error)}`);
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
  trace(
    `注册入口 fetch=${typeof fetchRegistry?.register} webServer=${typeof host.webServer?.register}`,
  );
  // 连接服务在场但没有信任校验：属于“以为是宿主鉴权、其实没人鉴权”，必须明确报出来。
  if (
    host.connection !== undefined &&
    typeof host.connection.requestRejection !== "function"
  ) {
    const message = "[compact-cat] connection 服务缺少 requestRejection：请求只过围栏，没有宿主鉴权";
    logger?.warn?.(message);
    trace(message);
  }
  if (fetchRegistry !== undefined && typeof fetchRegistry.register === "function") {
    for (const route of all) {
      try {
        const dispose = fetchRegistry.register({
          path: route.path,
          methods: ["GET", "HEAD"],
          requestBody: "none",
          fetch: async (request) => {
            try {
              const rejection = fence(request, host);
              if (rejection !== undefined) return json(rejection, { error: "rejected" });
              return route.answer(request);
            } catch (error) {
              trace(
                `fetch 路由处理失败 ${route.path}：${error instanceof Error ? error.message : String(error)}`,
              );
              return json(500, { error: "internal" });
            }
          },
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

/**
 * 注册一条**写**路由。
 *
 * 与 `installRoutes` 分开的原因是围栏不同：只读围栏对非 GET/HEAD 直接 405，
 * 而写路由要 POST + 自己的 `writeFence`（CSRF 头、幂等键、速率、体积）。
 *
 * 写路由只走 `connection.fetch`：它带的浏览器 cookie 才有宿主鉴权语义；
 * `webServer` 面没有那套鉴权，注册上去等于开一个绕过鉴权的写入口。
 */
export interface WritableRoute {
  path: string;
  methods: readonly string[];
  requestBody: "buffered";
  fetch(request: Request): Promise<Response>;
}

export function installWriteRoute(
  host: RouteHost,
  route: WritableRoute,
  trace: (message: string) => void = () => {},
): () => void {
  const registry = host.connectionFetch;
  if (registry === undefined || typeof registry.register !== "function") {
    trace(`写路由未注册 ${route.path}：宿主没有 connection.fetch`);
    return () => {};
  }
  try {
    const dispose = registry.register({
      path: route.path,
      methods: route.methods,
      requestBody: route.requestBody,
      // 箭头转发而不是直接传 `route.fetch`：方法引用会丢 `this`。
      fetch: (request: Request) => route.fetch(request),
    });
    trace(`写路由已注册 ${route.path}`);
    return () => {
      try {
        (dispose as () => void)?.();
      } catch {
        // 卸载失败不阻止其它清理。
      }
    };
  } catch (error) {
    trace(`写路由注册失败 ${route.path}：${error instanceof Error ? error.message : String(error)}`);
    return () => {};
  }
}

function disposeAll(disposers: (() => void)[]): void {
  // 幂等：热重载时我们主动卸一次，宿主生命周期结束时可能还会再调一次。
  const pending = disposers.splice(0, disposers.length);
  for (const dispose of pending) {
    try {
      dispose();
    } catch {
      // 清理失败不应阻止卸载。
    }
  }
}
