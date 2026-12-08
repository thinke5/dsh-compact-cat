/**
 * identity：一条内容"算同一份东西"的判据。
 *
 * survivor gate 只在**同 identity 类内**判幸存者：不同 identity 的两条内容互不相干，
 * 删掉一条不会让另一条失去意义。
 *
 * 三类 identity（计划 §4.4）：
 * - `content-hash`：内容逐字节相同（重复副本、重读）；
 * - `path`：同一文件路径（`read/stale` 的旧版本）；
 * - `call-signature`：同一次搜索的调用片段（`grep/miss`）。
 *
 * 纯函数：不依赖宿主、不读时钟。
 */
import { hashContent } from "../ledger/hash.js";
import { firstStringField, parseArgsObject } from "./args.js";

/** identity 的种类。 */
export type IdentityKind = "content-hash" | "path" | "call-signature";

/** 一个 identity：种类 + 键。同类同键才算"同一份东西"。 */
export interface Identity {
  kind: IdentityKind;
  key: string;
}

/** 两个 identity 是否指向同一份东西。 */
export function sameIdentity(a: Identity | undefined, b: Identity | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return a.kind === b.kind && a.key === b.key;
}

/**
 * `content-hash` identity：内容块数组的 canonical 哈希。
 *
 * 用 `hashContent`（键排序、无空白）而不是 `JSON.stringify`：
 * 同一份内容在不同事件里的键顺序可能不同。
 */
export async function contentIdentity(content: unknown): Promise<Identity> {
  return { kind: "content-hash", key: await hashContent(content) };
}

/**
 * `path` identity：工具参数里的路径。
 *
 * **用"拼写交集"而非归一化**（沿用 CREMATOR）：宁可少判也不错判。
 * `a/./b`、`a//b`、`A/B`（大小写不敏感的文件系统）都算不同路径——
 * 归一化会把两个不同文件当成同一份，删错内容。
 *
 * 取参数里的 `file_path` / `path` / `pattern`；都没有时返回 undefined
 * （调用方按"无 identity ⇒ 不参与 gate"处理）。
 */
export function pathIdentityOf(args: unknown): Identity | undefined {
  const hit = firstStringField(args, PATH_ARGS);
  return hit === undefined ? undefined : { kind: "path", key: hit.value };
}

/** 路径类参数的字段名（按优先级）。 */
const PATH_ARGS = ["file_path", "path", "pattern"] as const;

/**
 * `call-signature` identity：同一次搜索的调用片段。
 *
 * 用工具名 + 排序后的参数键 + 搜索模式：同一个 pattern 在同一工具下算同一类。
 * 参数值不参与（值不同就该是不同的搜索），只有键参与（形状相同）。
 */
export function callSignatureOf(tool: string, args: unknown): Identity | undefined {
  const parsed = parseArgs(args);
  if (parsed === undefined) return undefined;
  const keys = Object.keys(parsed).sort();
  const pattern = typeof parsed.pattern === "string" ? parsed.pattern : "";
  // 用 JSON 数组而不是 NUL 拼接：NUL 会让整个文件被当成二进制
  // （`file(1)` 判 data、编辑器的文本工具链拒绝读取）。
  return { kind: "call-signature", key: JSON.stringify([tool, keys, pattern]) };
}

/** 宽松解析参数：字符串走 JSON.parse，其它按原样（与策略层共用一份实现）。 */
const parseArgs = parseArgsObject;
