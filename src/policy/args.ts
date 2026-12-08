/**
 * 工具调用参数的宽松解析：字符串走 `JSON.parse`，对象按原样返回，其余一律 `undefined`。
 *
 * 参数在日志里可能是「已解析的对象」也可能是「原始 JSON 字符串」（不同工具/宿主
 * 版本两种都出现过），所以调用方不能假设其中一种。
 *
 * 纯函数、无宿主依赖；策略层与 identity 层共用同一份实现——早先 `identity.ts` 与
 * `cross-candidate.ts` 各写了一份逐字相同的 `parseArgs`，改一处忘改另一处会让
 * "同一份内容"与"同一份参数"用两套口径判定。
 */

/** 解析成功返回对象；数组、标量、畸形 JSON 都返回 `undefined`。 */
export function parseArgsObject(args: unknown): Record<string, unknown> | undefined {
  let value: unknown = args;
  if (typeof args === "string") {
    try {
      value = JSON.parse(args) as unknown;
    } catch {
      return undefined;
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/** 按顺序取第一个非空字符串字段（例如 `file_path` / `path` / `pattern`）。 */
export function firstStringField(
  args: unknown,
  keys: readonly string[],
): { key: string; value: string } | undefined {
  const parsed = parseArgsObject(args);
  if (parsed === undefined) return undefined;
  for (const key of keys) {
    const value = parsed[key];
    if (typeof value === "string" && value.length > 0) return { key, value };
  }
  return undefined;
}
