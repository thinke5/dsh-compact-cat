/**
 * 账本落盘：append-only JSONL，按会话一个文件。
 *
 * 与宿主的关系：**不依赖宿主**。只用到 Node 的 `node:fs` 与 `node:path`，
 * 所以它可以脱离 DSH 单测（崩溃场景、权限、坏行都能直接造）。
 *
 * 纪律：
 * - 账本不可写 ⇒ `refusing` 状态，**所有压缩以 typed 错误拒绝，transcript 永不被触碰**。
 * - 坏行按行隔离：一条损坏的行不能让整份账本不可读。
 * - `sessionId` 拼文件名走字符白名单，防路径穿越。
 * - 文件 0600、目录 0700：账本含句柄与哈希，不该被同机其它用户读到。
 */
import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  canTransition,
  isTerminal,
  pendingRecords,
  type CompactionRecord,
  type LedgerState,
} from "./record.js";

/** 账本目录的默认位置（与现有诊断 `compaction-spine/diag.log` 统一）。 */
export const DEFAULT_LEDGER_DIR = "compaction-spine/ledger";

/** 单个账本文件的大小上限；超过后轮转（保留 `.1`）。 */
const MAX_LEDGER_BYTES = 8 * 1024 * 1024;

/** 账本不可写时抛出的 typed 错误：调用方必须据此拒绝压缩，绝不能降级继续写。 */
export class LedgerRefusingError extends Error {
  readonly code = "LEDGER_REFUSING";
  constructor(readonly reason: string) {
    super(`账本不可写，拒绝压缩：${reason}`);
    this.name = "LedgerRefusingError";
  }
}

/**
 * `sessionId` → 安全文件名。
 *
 * `SessionId` 是宿主的不透明字符串，可能含 `/`、`..`、NUL。
 * 这里只放行 `[A-Za-z0-9._-]`，其余字符按 `~XXXX` 编码（与宿主 `encodeSegment` 同思路），
 * 并特判 `.` / `..` 防穿越。编码是单射的，不会碰撞。
 */
export function ledgerFileName(sessionId: string): string {
  if (sessionId.length === 0) throw new Error("空 sessionId 不能作为账本文件名");
  if (sessionId === ".") return "~002E.jsonl";
  if (sessionId === "..") return "~002E~002E.jsonl";
  let out = "";
  for (let index = 0; index < sessionId.length; index += 1) {
    const code = sessionId.charCodeAt(index);
    const char = sessionId[index] ?? "";
    out += /^[A-Za-z0-9._-]$/.test(char) ? char : `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
  }
  return `${out}.jsonl`;
}

/** 解析 `DSH_HOME`：宿主未设置时按现状用 `$HOME/.dsh`。 */
export function resolveLedgerDir(configured: string | undefined): string {
  if (configured !== undefined && configured.length > 0) return configured;
  const home = process.env.DSH_HOME;
  const base = home !== undefined && home.length > 0 ? home : join(homedir(), ".dsh");
  return join(base, DEFAULT_LEDGER_DIR);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验一条记录：字段齐全、类型正确。坏记录一律丢弃（调用方按行隔离）。 */
export function parseRecord(line: string): CompactionRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const {
    id,
    handle,
    sessionId,
    targetSeq,
    replaceSeq,
    policy,
    action,
    originalHash,
    hashVersion,
    originalTokens,
    replacedTokens,
    turn,
    generation,
    state,
    at,
  } = parsed;
  if (typeof id !== "string" || id.length === 0) return undefined;
  if (typeof handle !== "string" || typeof sessionId !== "string") return undefined;
  if (typeof targetSeq !== "number" || !Number.isInteger(targetSeq) || targetSeq < 0) return undefined;
  if (replaceSeq !== undefined && (typeof replaceSeq !== "number" || !Number.isInteger(replaceSeq))) {
    return undefined;
  }
  if (!isRecord(policy) || typeof policy.id !== "string" || typeof policy.version !== "number") {
    return undefined;
  }
  if (typeof action !== "string" || typeof originalHash !== "string") return undefined;
  if (typeof hashVersion !== "number" || typeof originalTokens !== "number") return undefined;
  if (typeof replacedTokens !== "number" || typeof turn !== "number") return undefined;
  if (typeof generation !== "number" || typeof at !== "string") return undefined;
  if (state !== "prepared" && state !== "applied" && state !== "abandoned" && state !== "unknown") {
    return undefined;
  }
  return {
    id,
    handle,
    sessionId,
    targetSeq,
    ...(replaceSeq === undefined ? {} : { replaceSeq }),
    policy: { id: policy.id, version: policy.version },
    action: action as CompactionRecord["action"],
    originalHash,
    hashVersion,
    originalTokens,
    replacedTokens,
    turn,
    generation,
    state,
    at,
  };
}

/** 账本读写面。 */
export interface Ledger {
  /** 该会话的账本目录是否可用；不可用时 `append` 抛 `LedgerRefusingError`。 */
  readonly dir: string;
  /** 读入全部记录（坏行跳过）；文件不存在返回空数组。 */
  read(sessionId: string): Promise<CompactionRecord[]>;
  /** 追加一条记录；不可写时抛 `LedgerRefusingError`。 */
  append(sessionId: string, record: CompactionRecord): Promise<void>;
  /**
   * 启动对账：对每条悬空的 `prepared`，按 `replaceSeq` 问日志"这条 replace 在不在"，
   * 补一条终态记录。
   *
   * `hasReplace` 由调用方提供（唯一真相是日志，宿主没有"某次 append 是否落盘"的查询 API）。
   * 它抛错表示日志不可查 ⇒ 写 `unknown` 并返回需要停用压缩的会话 id 列表。
   */
  reconcile(
    sessionId: string,
    hasReplace: (replaceSeq: number) => Promise<boolean>,
  ): Promise<{ settled: CompactionRecord[]; logUnreadable: boolean }>;
}

export function createLedger(dir: string): Ledger {
  const pathOf = (sessionId: string): string => join(dir, ledgerFileName(sessionId));

  /** 确保目录存在且可写；任何失败都转成 `LedgerRefusingError`。 */
  const ensureWritable = async (): Promise<void> => {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await access(dir, constants.W_OK);
    } catch (error) {
      throw new LedgerRefusingError(error instanceof Error ? error.message : String(error));
    }
  };

  return {
    dir,
    async read(sessionId) {
      let text: string;
      try {
        text = await readFile(pathOf(sessionId), "utf8");
      } catch (error) {
        // 文件不存在是正常状态（该会话还没压缩过）；其它错误才拒绝。
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw new LedgerRefusingError(error instanceof Error ? error.message : String(error));
      }
      const records: CompactionRecord[] = [];
      for (const line of text.split("\n")) {
        if (line.trim().length === 0) continue;
        const record = parseRecord(line);
        // 坏行按行隔离：一条损坏的行不能让整份账本不可读。
        if (record !== undefined) records.push(record);
      }
      return records;
    },
    async append(sessionId, record) {
      await ensureWritable();
      const path = pathOf(sessionId);
      try {
        const info = await stat(path).catch(() => undefined);
        if (info !== undefined && info.size >= MAX_LEDGER_BYTES) {
          // 轮转：保留一份 `.1`，不删旧数据（账本是可回溯的）。
          await rename(path, `${path}.1`);
        }
        await appendFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      } catch (error) {
        throw new LedgerRefusingError(error instanceof Error ? error.message : String(error));
      }
    },
    async reconcile(sessionId, hasReplace) {
      const records = await this.read(sessionId);
      const pending = pendingRecords(records);
      const settled: CompactionRecord[] = [];
      let logUnreadable = false;
      for (const record of pending) {
        let state: LedgerState;
        try {
          if (record.replaceSeq === undefined) {
            // 连 replaceSeq 都没有：append 在分配 seq 之前就崩了，必未落盘。
            state = "abandoned";
          } else {
            state = (await hasReplace(record.replaceSeq)) ? "applied" : "abandoned";
          }
        } catch {
          // 日志不可查：不能"视为已应用"，必须停用该会话压缩。
          state = "unknown";
          logUnreadable = true;
        }
        if (!canTransition("prepared", state)) continue;
        const next: CompactionRecord = { ...record, state, at: new Date().toISOString() };
        await this.append(sessionId, next);
        settled.push(next);
      }
      return { settled, logUnreadable };
    },
  };
}

/** 一条记录是否已经是"有结论"的终态（供对账与 UI 判断）。 */
export { isTerminal };
