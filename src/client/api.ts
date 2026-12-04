/**
 * 浏览器侧取数：轮询 host 的只读路由。
 * 只 GET；不写任何状态。返回值一律过 `parse.ts` 的运行时校验，不直接 `as` 成领域类型。
 */
import type { DetailView, TrajectorySnapshot } from "../trajectory/types.js";
import { HttpError } from "./failure.js";
import { parseDetail, parseSnapshot } from "./parse.js";

export const LIST_PATH = "/api/compact-cat/trajectory";
export const DETAIL_PATH = "/api/compact-cat/detail";

export interface FetchLike {
  (input: string, init?: { signal?: AbortSignal; cache?: RequestCache }): Promise<Response>;
}

/** `response.json()` 的结果只当 `unknown` 用。 */
async function readJson(response: Response): Promise<unknown> {
  return (await response.json()) as unknown;
}

export async function fetchSnapshot(
  fetchImpl: FetchLike,
  sessionId: string,
  turns: number,
  signal?: AbortSignal,
): Promise<TrajectorySnapshot> {
  // turns 为 0 时不下发该参数：宿主退回它配置的默认窗口。
  const query = new URLSearchParams({ session: sessionId });
  if (turns > 0) query.set("turns", String(turns));
  const response = await fetchImpl(`${LIST_PATH}?${query.toString()}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new HttpError(response.status, "trajectory");
  return parseSnapshot(await readJson(response));
}

export async function fetchDetail(
  fetchImpl: FetchLike,
  sessionId: string,
  seq: number,
  subCallId?: string,
  signal?: AbortSignal,
): Promise<DetailView> {
  const query = new URLSearchParams({ session: sessionId, seq: String(seq) });
  if (subCallId !== undefined) query.set("sub", subCallId);
  const response = await fetchImpl(`${DETAIL_PATH}?${query.toString()}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new HttpError(response.status, "detail");
  return parseDetail(await readJson(response));
}
