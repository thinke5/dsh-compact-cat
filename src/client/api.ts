/**
 * 浏览器侧取数：定时轮询 host 的只读路由，并把会话增量交给调用方。
 * 只 GET；不写任何状态。
 */
import type { DetailView, TrajectorySnapshot } from "../trajectory/types.js";

export const LIST_PATH = "/api/compact-cat/trajectory";
export const DETAIL_PATH = "/api/compact-cat/detail";

export interface FetchLike {
  (input: string, init?: { signal?: AbortSignal; cache?: RequestCache }): Promise<Response>;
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
  if (!response.ok) throw new Error(`trajectory ${response.status}`);
  return (await response.json()) as TrajectorySnapshot;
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
  if (!response.ok) throw new Error(`detail ${response.status}`);
  return (await response.json()) as DetailView;
}
