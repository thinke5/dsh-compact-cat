/**
 * 接口返回值的轻量运行时校验。
 *
 * `response.json()` 直接 `as` 成领域类型时，缺字段要到渲染期才炸，而且报错位置
 * 离原因很远（表现为“面板一片空白”）。这里在解析期就拒绝，错误信息带上字段路径
 * （如 `stats.calls`、`turns[0].items[0].tokens.input`），便于对照服务端排查。
 *
 * 只做“结构与类型”级别的校验：字段存在、类型对、枚举值合法；不做业务语义判断。
 * 刻意**不校验 `tokens.output` 与 `decision`**：两者即将从契约里删除。
 */
import type { DetailView, TrajectorySnapshot, TurnNode } from "../trajectory/types.js";

/** 校验失败：消息里带字段路径。 */
export class ParseError extends Error {
  readonly field: string;

  constructor(field: string, reason: string) {
    super(`字段 ${field} 非法：${reason}`);
    this.name = "ParseError";
    this.field = field;
  }
}

type Bag = Record<string, unknown>;

function fail(field: string, reason: string): never {
  throw new ParseError(field, reason);
}

function isBag(value: unknown, field: string): value is Bag {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail(field, `应为对象，实际是 ${describe(value)}`);
  return true;
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "数组";
  return typeof value;
}

function num(bag: Bag, key: string, path: string): number {
  const value = bag[key];
  if (typeof value !== "number" || !Number.isFinite(value)) fail(path, `应为有限数字，实际是 ${describe(value)}`);
  return value;
}

function str(bag: Bag, key: string, path: string): string {
  const value = bag[key];
  if (typeof value !== "string") fail(path, `应为字符串，实际是 ${describe(value)}`);
  return value;
}

function optionalStr(bag: Bag, key: string, path: string): void {
  const value = bag[key];
  if (value !== undefined && typeof value !== "string") fail(path, `应为字符串或缺省，实际是 ${describe(value)}`);
}

function optionalNum(bag: Bag, key: string, path: string): void {
  const value = bag[key];
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value)))
    fail(path, `应为有限数字或缺省，实际是 ${describe(value)}`);
}

function optionalBool(bag: Bag, key: string, path: string): void {
  const value = bag[key];
  if (value !== undefined && typeof value !== "boolean")
    fail(path, `应为布尔或缺省，实际是 ${describe(value)}`);
}

/** 处理结果有摘、删、已恢复三种；其它值说明服务端与客户端的契约对不上。 */
function optionalFate(bag: Bag, key: string, path: string): void {
  const value = bag[key];
  if (value === undefined) return;
  if (value !== "extract" && value !== "prune" && value !== "restored")
    fail(path, `应为 "extract"、"prune" 或 "restored"，实际是 ${describe(value)}`);
}

function list(bag: Bag, key: string, path: string): unknown[] {
  const value = bag[key];
  if (!Array.isArray(value)) fail(path, `应为数组，实际是 ${describe(value)}`);
  return value;
}

/** `tokens` 至少要有 `input`；`output` 不再校验。 */
function checkTokens(value: unknown, path: string): void {
  if (!isBag(value, path)) return;
  num(value, "input", `${path}.input`);
}

function checkRef(value: unknown, path: string): void {
  if (!isBag(value, path)) return;
  num(value, "seq", `${path}.seq`);
  optionalStr(value, "callId", `${path}.callId`);
  optionalStr(value, "subCallId", `${path}.subCallId`);
}

function checkItem(value: unknown, path: string): void {
  if (!isBag(value, path)) return;
  str(value, "id", `${path}.id`);
  str(value, "label", `${path}.label`);
  str(value, "kind", `${path}.kind`);
  if (typeof value.visible !== "boolean") fail(`${path}.visible`, `应为布尔，实际是 ${describe(value.visible)}`);
  checkRef(value.ref, `${path}.ref`);
  checkTokens(value.tokens, `${path}.tokens`);
  optionalNum(value, "resultTokens", `${path}.resultTokens`);
  optionalBool(value, "isError", `${path}.isError`);
  optionalBool(value, "toolCallOnly", `${path}.toolCallOnly`);
  optionalStr(value, "tool", `${path}.tool`);
  optionalFate(value, "fate", `${path}.fate`);
  optionalFate(value, "resultFate", `${path}.resultFate`);
  // 子调用是递归结构：逐层校验，否则深层缺字段照样在渲染期炸。
  const children = list(value, "children", `${path}.children`);
  children.forEach((child, index) => checkItem(child, `${path}.children[${index}]`));
}

function checkTurn(value: unknown, path: string): void {
  if (!isBag(value, path)) return;
  num(value, "turn", `${path}.turn`);
  str(value, "note", `${path}.note`);
  num(value, "openTokens", `${path}.openTokens`);
  num(value, "grewTokens", `${path}.grewTokens`);
  num(value, "closeTokens", `${path}.closeTokens`);
  const items = list(value, "items", `${path}.items`);
  items.forEach((item, index) => checkItem(item, `${path}.items[${index}]`));
}

/** 领域类型守卫：只判结构，不构造对象（`output` / `decision` 不参与）。 */
export function isSnapshot(value: unknown): value is TrajectorySnapshot {
  if (!isBag(value, "snapshot")) return false;
  if (!isBag(value.session, "snapshot.session")) return false;
  str(value.session, "id", "snapshot.session.id");
  str(value.session, "title", "snapshot.session.title");
  optionalStr(value.session, "provider", "snapshot.session.provider");
  optionalStr(value.session, "model", "snapshot.session.model");
  optionalNum(value.session, "contextWindow", "snapshot.session.contextWindow");

  if (!isBag(value.system, "snapshot.system")) return false;
  num(value.system, "tokens", "snapshot.system.tokens");
  const tools = list(value.system, "tools", "snapshot.system.tools");
  tools.forEach((tool, index) => {
    const path = `snapshot.system.tools[${index}]`;
    if (!isBag(tool, path)) return;
    str(tool, "name", `${path}.name`);
    num(tool, "tokens", `${path}.tokens`);
  });

  const turns = list(value, "turns", "turns");
  turns.forEach((turn, index) => checkTurn(turn, `turns[${index}]`));

  num(value, "turnCount", "turnCount");
  num(value, "earlierTurns", "earlierTurns");
  num(value, "compactions", "compactions");

  if (!isBag(value.stats, "stats")) return false;
  num(value.stats, "calls", "stats.calls");
  num(value.stats, "subs", "stats.subs");
  num(value.stats, "items", "stats.items");
  num(value.stats, "totalTokens", "stats.totalTokens");

  if (!isBag(value.defer, "defer")) return false;
  num(value.defer, "count", "defer.count");
  num(value.defer, "tokens", "defer.tokens");
  const byTool = list(value.defer, "byTool", "defer.byTool");
  byTool.forEach((entry, index) => {
    const path = `defer.byTool[${index}]`;
    if (!isBag(entry, path)) return;
    str(entry, "tool", `${path}.tool`);
    num(entry, "count", `${path}.count`);
    num(entry, "tokens", `${path}.tokens`);
  });

  if (value.measurement !== "meter" && value.measurement !== "estimate")
    fail("measurement", `应为 "meter" 或 "estimate"，实际是 ${describe(value.measurement)}`);
  return true;
}

export function isDetail(value: unknown): value is DetailView {
  if (!isBag(value, "detail")) return false;
  str(value, "kind", "kind");
  str(value, "label", "label");
  optionalStr(value, "arguments", "arguments");
  optionalStr(value, "result", "result");
  optionalStr(value, "shadowed", "shadowed");
  optionalStr(value, "resultRaw", "resultRaw");
  optionalStr(value, "raw", "raw");
  checkTokens(value.tokens, "tokens");
  return true;
}

/** 解析快照：非法时抛 `ParseError`（消息带字段路径）。 */
export function parseSnapshot(value: unknown): TrajectorySnapshot {
  if (!isSnapshot(value)) fail("snapshot", "结构不合法");
  return value;
}

/** 解析详情：非法时抛 `ParseError`（消息带字段路径）。 */
export function parseDetail(value: unknown): DetailView {
  if (!isDetail(value)) fail("detail", "结构不合法");
  return value;
}

/** 轮次列表的独立入口：供只关心轮次的调用方复用。 */
export function parseTurns(value: unknown): TurnNode[] {
  if (!Array.isArray(value)) fail("turns", `应为数组，实际是 ${describe(value)}`);
  value.forEach((turn, index) => checkTurn(turn, `turns[${index}]`));
  return value as TurnNode[];
}
