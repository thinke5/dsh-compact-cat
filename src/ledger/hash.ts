/**
 * 原文的 canonical 哈希与句柄。
 *
 * 纯函数：不依赖宿主、不读时钟、不访问磁盘。
 *
 * 为什么需要 canonical：原文是内容块数组，`JSON.stringify` 的键顺序、Unicode 归一化、
 * 空白都会让同一份内容算出不同哈希。recall 校验"取回的原文就是压缩时那份"必须靠
 * 稳定哈希，否则会随机报 corruption。
 */

/** 当前 canonical 规范化版本；升级算法时递增，账本按版本解析。 */
export const HASH_VERSION = 1;

/**
 * 递归规范化一个 JSON 值：对象键按字典序排序、丢弃 `undefined` 成员、
 * 拒绝不可无损序列化的值。
 *
 * 键排序用 `localeCompare` 会随运行时 locale 变化，所以用码点比较。
 */
export function canonicalize(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    // -0 与非有限数在 JSON 里不可往返：统一成字符串，避免"哈希对但内容错"。
    if (!Number.isFinite(value)) return String(value);
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const keys = Object.keys(source)
      .filter((key) => source[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const out: Record<string, unknown> = {};
    for (const key of keys) out[key] = canonicalize(source[key]);
    return out;
  }
  // function / symbol / bigint / undefined：无法无损表示。
  return undefined;
}

/** 规范化的 JSON 文本：无空白、键有序。 */
export function canonicalJson(value: unknown): string {
  const normalized = canonicalize(value);
  return normalized === undefined ? "null" : JSON.stringify(normalized);
}

/**
 * 原文哈希的输入范围：只取 `message.content`（内容块数组）。
 *
 * 不含 `message` 外层的 `role`/`source`/`toolCallId`——restore 写回时这些字段
 * 必须与原事件完全一致（宿主只允许改 `content`），所以它们不构成"内容是否被换过"
 * 的判据；含进去反而会让"同一内容、不同事件包装"的等价原文算出不同哈希。
 */
export function hashInputOf(content: unknown): unknown {
  return { v: HASH_VERSION, content };
}

/**
 * 计算原文哈希。
 *
 * 用宿主环境自带的 `crypto.subtle`（Node 22+ 与浏览器都有），不引入依赖。
 * 纯函数性质靠"同样的输入永远得到同样的输出"保证，不靠同步。
 */
export async function hashContent(content: unknown): Promise<string> {
  const text = canonicalJson(hashInputOf(content));
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 句柄前缀：占位文本里给模型看的形式。 */
export const HANDLE_PREFIX = "cc";

/**
 * 句柄：`cc:<完整 sessionId>:<targetSeq>`。
 *
 * 用完整 sessionId 而非短码：短码需要映射表、生成算法与碰撞处理，fork/子 agent 下
 * 必然失败。完整 id 让句柄自解释、可跨进程解析，代价只是占位文本长一点。
 */
export function makeHandle(sessionId: string, targetSeq: number): string {
  return `${HANDLE_PREFIX}:${sessionId}:${targetSeq}`;
}

export interface ParsedHandle {
  sessionId: string;
  targetSeq: number;
}

/**
 * 解析句柄。宽松接受几种等价写法（模型可能漏前缀、多带引号或空白），
 * 但**不接受**缺 sessionId 或 targetSeq 非整数的形式。
 */
export function parseHandle(raw: string): ParsedHandle | undefined {
  const text = raw.trim().replace(/^["'`]+|["'`]+$/g, "");
  const parts = text.split(":");
  if (parts.length !== 3) return undefined;
  const [prefix, sessionId, seqText] = parts;
  if (prefix !== HANDLE_PREFIX) return undefined;
  if (sessionId === undefined || sessionId.length === 0) return undefined;
  if (seqText === undefined || !/^(0|[1-9]\d*)$/.test(seqText)) return undefined;
  const targetSeq = Number(seqText);
  if (!Number.isSafeInteger(targetSeq)) return undefined;
  return { sessionId, targetSeq };
}
