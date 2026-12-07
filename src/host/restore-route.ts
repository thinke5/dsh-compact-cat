/**
 * 恢复的写路由：`POST /api/compact-cat/restore`。
 *
 * 与只读路由**不是同一套围栏**（`write-fence.ts`）：只读围栏对非 GET/HEAD 直接 405。
 *
 * UI **只发意图**：这里把请求转成"待办恢复"，由 `agent.followup(marker)` 开启
 * marker turn，在该轮的 `agent/pre-step` 里真正写会话（`recall/restore.ts`）。
 * 客户端永远不能直接改写会话。
 */
import { createWriteGuardState, writeFence, noteWrite, idempotentHit, rememberIdempotent, bodyTooLarge, MAX_BODY_BYTES, type WriteRequest } from "./write-fence.js";
import { markerMessage } from "../recall/restore.js";

/** 待办恢复：等 marker turn 的 pre-step 消费。 */
export interface PendingRestore {
  handle: string;
  resolve(accepted: boolean): void;
}

/** 写路由需要的宿主能力。 */
export interface RestoreRouteHost {
  connection?: { requestRejection?(request: unknown): number | undefined };
  /** 发起 marker turn；不可用时返回 false。 */
  startMarkerTurn(sessionId: string, marker: unknown): boolean;
  /** 记一条诊断。 */
  trace(message: string): void;
}

export interface RestoreRoute {
  path: string;
  methods: readonly string[];
  requestBody: "buffered";
  fetch(request: Request): Promise<Response>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** 从 Fetch Request 抽出写围栏需要的字段。 */
function toWriteRequest(request: Request): WriteRequest {
  const headers: Record<string, string | undefined> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return { method: request.method, headers, url: request.url };
}

export function createRestoreRoute(host: RestoreRouteHost): RestoreRoute {
  const state = createWriteGuardState();

  return {
    path: "/api/compact-cat/restore",
    methods: ["POST"],
    requestBody: "buffered",
    async fetch(request: Request): Promise<Response> {
      const input = toWriteRequest(request);
      const verdict = writeFence(input, host.connection, state, Date.now());
      if (!verdict.ok) {
        host.trace(`恢复请求被围栏拒绝：${verdict.reason}`);
        return json(verdict.status, { accepted: false, reason: verdict.reason });
      }

      // 幂等：同一个 key 重复提交直接回放上次的结果。
      const hit = idempotentHit(state, verdict.idempotencyKey);
      if (hit !== undefined) return new Response(hit, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });

      const declared = Number(request.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && bodyTooLarge(declared)) {
        return json(413, { accepted: false, reason: `请求体超过 ${MAX_BODY_BYTES} 字节` });
      }

      let body: { session?: unknown; handle?: unknown };
      try {
        body = (await request.json()) as { session?: unknown; handle?: unknown };
      } catch {
        return json(400, { accepted: false, reason: "请求体不是合法 JSON" });
      }
      const sessionId = typeof body.session === "string" ? body.session : undefined;
      const handle = typeof body.handle === "string" ? body.handle : undefined;
      if (sessionId === undefined || handle === undefined) {
        return json(400, { accepted: false, reason: "缺少 session 或 handle" });
      }

      noteWrite(state, Date.now());

      // 开启 marker turn：marker 消息不进 transcript（S2 实测）。
      const started = host.startMarkerTurn(sessionId, markerMessage(handle));
      const answer = started
        ? { accepted: true, reason: "已开启标记轮次，恢复在该轮的 pre-step 里执行" }
        : { accepted: false, reason: "无法开启标记轮次（agent 不可用或正忙）" };
      const text = JSON.stringify(answer);
      rememberIdempotent(state, verdict.idempotencyKey, text);
      return new Response(text, { status: started ? 202 : 409, headers: { "content-type": "application/json; charset=utf-8" } });
    },
  };
}
