/**
 * per-session 诊断的浏览器侧取数与解析。
 *
 * 为什么需要它：M3 的验收前置是"跳过原因在诊断通道与面板上都可见"——
 * 首次开启压缩时如果看不到为什么没生效，用户只会觉得"开了没反应"。
 *
 * 只 GET；返回值一律过运行时校验，不直接 `as` 成领域类型（与 `parse.ts` 同纪律）。
 */
import { HttpError } from "./failure.js";
import type { FetchLike } from "./api.js";

export const SESSION_DIAG_PATH = "/api/compact-cat/session-diag";

/** 一条诊断记录（与 `src/host/diagnostics.ts` 的 `DiagEntry` 对应）。 */
export interface DiagEntry {
  at: string;
  turn: number;
  kind: "skip" | "pass" | "error";
  reason?: string;
  message: string;
  edits?: number;
  freedTokens?: number;
}

/** 一个会话的诊断快照。 */
export interface SessionDiag {
  session: string;
  /** 该会话的压缩是否已被停用（熔断 / 对账 unknown）。 */
  disabled: boolean;
  entries: DiagEntry[];
}

/** 解析失败：消息带字段路径。 */
export class DiagParseError extends Error {
  constructor(readonly field: string, reason: string) {
    super(`字段 ${field} 非法：${reason}`);
    this.name = "DiagParseError";
  }
}

function isBag(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "数组";
  return typeof value;
}

const KINDS = new Set(["skip", "pass", "error"]);

/** 解析一条诊断记录；非法时抛 `DiagParseError`。 */
export function parseDiagEntry(value: unknown, path: string): DiagEntry {
  if (!isBag(value)) throw new DiagParseError(path, `应为对象，实际是 ${describe(value)}`);
  const at = value.at;
  if (typeof at !== "string") throw new DiagParseError(`${path}.at`, `应为字符串，实际是 ${describe(at)}`);
  const turn = value.turn;
  if (typeof turn !== "number" || !Number.isFinite(turn)) {
    throw new DiagParseError(`${path}.turn`, `应为有限数字，实际是 ${describe(turn)}`);
  }
  const kind = value.kind;
  if (typeof kind !== "string" || !KINDS.has(kind)) {
    throw new DiagParseError(`${path}.kind`, `应为 skip/pass/error，实际是 ${describe(kind)}`);
  }
  const message = value.message;
  if (typeof message !== "string") {
    throw new DiagParseError(`${path}.message`, `应为字符串，实际是 ${describe(message)}`);
  }
  const entry: DiagEntry = { at, turn, kind: kind as DiagEntry["kind"], message };
  if (value.reason !== undefined) {
    if (typeof value.reason !== "string") {
      throw new DiagParseError(`${path}.reason`, `应为字符串或缺省，实际是 ${describe(value.reason)}`);
    }
    entry.reason = value.reason;
  }
  if (value.edits !== undefined) {
    if (typeof value.edits !== "number" || !Number.isFinite(value.edits)) {
      throw new DiagParseError(`${path}.edits`, `应为有限数字或缺省，实际是 ${describe(value.edits)}`);
    }
    entry.edits = value.edits;
  }
  if (value.freedTokens !== undefined) {
    if (typeof value.freedTokens !== "number" || !Number.isFinite(value.freedTokens)) {
      throw new DiagParseError(
        `${path}.freedTokens`,
        `应为有限数字或缺省，实际是 ${describe(value.freedTokens)}`,
      );
    }
    entry.freedTokens = value.freedTokens;
  }
  return entry;
}

/** 解析整个会话诊断响应。 */
export function parseSessionDiag(value: unknown): SessionDiag {
  if (!isBag(value)) throw new DiagParseError("sessionDiag", `应为对象，实际是 ${describe(value)}`);
  const session = value.session;
  if (typeof session !== "string") {
    throw new DiagParseError("sessionDiag.session", `应为字符串，实际是 ${describe(session)}`);
  }
  if (typeof value.disabled !== "boolean") {
    throw new DiagParseError("sessionDiag.disabled", `应为布尔，实际是 ${describe(value.disabled)}`);
  }
  const entries = value.entries;
  if (!Array.isArray(entries)) {
    throw new DiagParseError("sessionDiag.entries", `应为数组，实际是 ${describe(entries)}`);
  }
  return {
    session,
    disabled: value.disabled,
    entries: entries.map((entry, index) => parseDiagEntry(entry, `sessionDiag.entries[${index}]`)),
  };
}

/** 取某会话的诊断。 */
export async function fetchSessionDiag(
  fetchImpl: FetchLike,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionDiag> {
  const query = new URLSearchParams({ session: sessionId });
  const response = await fetchImpl(`${SESSION_DIAG_PATH}?${query.toString()}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new HttpError(response.status, "session-diag");
  return parseSessionDiag((await response.json()) as unknown);
}

/** 最近一条诊断（状态条只显示一条）。 */
export function latestEntry(diag: SessionDiag | undefined): DiagEntry | undefined {
  return diag?.entries.at(-1);
}
