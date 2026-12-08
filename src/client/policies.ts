/**
 * 客户端取数与校验：策略目录（`/api/compact-cat/policies`）。
 *
 * 策略清单只在宿主侧定义一份（`src/policy/catalog.ts`），这里**只做校验**，
 * 不复制策略表——复制就会漂移，而漂移要到运行时才看得见。
 *
 * 与 `parse.ts` / `session-diag.ts` 同纪律：`response.json()` 只当 `unknown`，
 * 逐字段验完才交给渲染层。
 */
import { HttpError } from "./failure.js";
import type { FetchLike } from "./api.js";
import { POLICIES_PATH } from "../policy/catalog.js";

export { POLICIES_PATH };

/** 目录里的一条策略。 */
export interface PolicyCatalogEntry {
  id: string;
  /** 适用工具；`["*"]` 表示不限工具。 */
  tools: string[];
  /** 是否属于跨候选表（要看别的候选才能判定）。 */
  cross: boolean;
  /** 是否必须过 survivor gate。 */
  gated: boolean;
  /** 仅在带 `tool` 查询时回传：该策略是否适用于这个工具。 */
  match?: boolean;
}

export interface PolicyCatalogData {
  version: number;
  policies: PolicyCatalogEntry[];
}

/** 解析失败：消息带字段路径。 */
export class PolicyParseError extends Error {
  readonly field: string;

  constructor(field: string, reason: string) {
    super(`字段 ${field} 非法：${reason}`);
    this.name = "PolicyParseError";
    this.field = field;
  }
}

function fail(field: string, reason: string): never {
  throw new PolicyParseError(field, reason);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "数组";
  return typeof value;
}

function bag(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail(field, `应为对象，实际是 ${describe(value)}`);
  return value as Record<string, unknown>;
}

function parseEntry(value: unknown, field: string): PolicyCatalogEntry {
  const raw = bag(value, field);
  if (typeof raw.id !== "string" || raw.id.length === 0) fail(`${field}.id`, "应为非空字符串");
  if (!Array.isArray(raw.tools) || raw.tools.some((tool) => typeof tool !== "string"))
    fail(`${field}.tools`, `应为字符串数组，实际是 ${describe(raw.tools)}`);
  if (typeof raw.cross !== "boolean") fail(`${field}.cross`, `应为布尔，实际是 ${describe(raw.cross)}`);
  if (typeof raw.gated !== "boolean") fail(`${field}.gated`, `应为布尔，实际是 ${describe(raw.gated)}`);
  if (raw.match !== undefined && typeof raw.match !== "boolean")
    fail(`${field}.match`, `应为布尔或缺省，实际是 ${describe(raw.match)}`);
  return {
    id: raw.id,
    tools: raw.tools as string[],
    cross: raw.cross,
    gated: raw.gated,
    ...(raw.match === undefined ? {} : { match: raw.match }),
  };
}

export function parsePolicyCatalog(payload: unknown): PolicyCatalogData {
  const raw = bag(payload, "（根）");
  if (typeof raw.version !== "number" || !Number.isFinite(raw.version))
    fail("version", `应为有限数字，实际是 ${describe(raw.version)}`);
  if (!Array.isArray(raw.policies)) fail("policies", `应为数组，实际是 ${describe(raw.policies)}`);
  return {
    version: raw.version,
    policies: raw.policies.map((entry, index) => parseEntry(entry, `policies[${index}]`)),
  };
}

/**
 * 按工具过滤：`match` 缺省时（未带 `tool` 的响应）退回到 `tools` 字段自行判断。
 *
 * 两种情况都要认，因为面板可能缓存了不带 `tool` 的全表响应。
 */
export function catalogForTool(
  catalog: PolicyCatalogData,
  tool: string | undefined,
): PolicyCatalogEntry[] {
  if (tool === undefined || tool.length === 0) return [];
  return catalog.policies.filter((entry) =>
    entry.match === undefined
      ? entry.tools.includes("*") || entry.tools.includes(tool)
      : entry.match,
  );
}

export async function fetchPolicies(
  fetchImpl: FetchLike,
  tool: string | undefined,
  signal?: AbortSignal,
): Promise<PolicyCatalogData> {
  const query = new URLSearchParams();
  if (tool !== undefined && tool.length > 0) query.set("tool", tool);
  const suffix = query.toString();
  const response = await fetchImpl(`${POLICIES_PATH}${suffix.length === 0 ? "" : `?${suffix}`}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new HttpError(response.status, "policies");
  return parsePolicyCatalog((await response.json()) as unknown);
}
