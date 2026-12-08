/**
 * 需要跨候选上下文才能判定的策略。
 *
 * 与 `policy/index.ts` 里三条单候选策略（`error/keep`、`bash/placeholder`、
 * `noop/keep`）的区别：这里每一条都要看**别的候选**才能下判断
 * ——"之后有没有写入""有没有字节相同的副本""有没有更晚的重读"。
 *
 * 全部纯函数：不依赖宿主、不读时钟。
 *
 * 其中 `read/reread` / `read/duplicate` / `grep/miss` 会产出 `drop` 或 `seal`
 * （内容从模型可见上下文里消失），所以**必须**过 survivor gate
 * （`survivor-gate.ts`）。`read/stale` 声明 `exemptFromGate`：旧版本按设计丢弃。
 */
import { pathIdentityOf, type Identity } from "./identity.js";
import { firstStringField } from "./args.js";
import type { Candidate } from "./candidate.js";
import type { Policy, PolicyDecision } from "./index.js";

/** 候选的纯文本。 */
function textOf(candidate: Candidate): string {
  return candidate.content
    .map((block) => {
      if (typeof block !== "object" || block === null) return "";
      const record = block as { type?: unknown; text?: unknown };
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

/** 内容块数组的规范化指纹（同步版：gate 与策略共用，不需要 sha256）。 */
function fingerprint(content: unknown): string {
  return JSON.stringify(content);
}

/**
 * `read/stale`：同一路径之后有**成功**写入 ⇒ 旧读取结果已过期。
 *
 * 判定 `placeholder`（留头尾摘录 + 句柄）而不是 `drop`：模型可能还需要旧版本里的
 * 某几行做对比，全删会失去线索。
 *
 * **声明 `exemptFromGate`**：旧版本按设计丢弃，不参与 survivor gate——
 * 否则 gate 会因为"同 path 类内没有活副本"而取消它（新版在保留窗口里、
 * 根本不是候选，gate 看不到）。
 */
export const readStale: Policy & { identityOf(candidate: Candidate): Identity | undefined; exemptFromGate: true } = {
  id: "read/stale",
  tools: ["read"],
  cross: true,
  exemptFromGate: true,
  identityOf: (candidate) => pathIdentityOf(candidate.args),
  applies(candidate, context) {
    if (candidate.tool !== "read") return false;
    const identity = pathIdentityOf(candidate.args);
    if (identity === undefined) return false;
    // 只压成功的读取：失败结果交给 error/keep。
    if (candidate.outcome === "failure") return false;
    return context.pathWrittenAfter?.(identity.key, candidate.seq) === true;
  },
  decide(candidate, context) {
    return {
      policy: "read/stale",
      decision: {
        action: "placeholder",
        content: context.placeholderOf({
          handle: context.handle,
          tool: candidate.tool,
          turn: candidate.turn,
          originalTokens: context.tokens,
          outcome: candidate.outcome,
          text: textOf(candidate),
        }),
        reason: "同一路径之后有成功写入，这份读取已过期",
      },
    };
  },
};

/**
 * `read/duplicate`：字节完全相同的重复副本 ⇒ 保留最早一份，其余 `drop`。
 *
 * **必须过 gate**：若全部副本都被判 drop，gate 会取消它们（同 identity 内无活副本）。
 *
 * **`applies()` 必须自己查工具名**：`tools` 只是给面板看的元数据，不参与判定。
 * 漏了这一句，两条内容相同的 `bash` 输出会被当成"重复的 read"删成墓碑。
 */
export const readDuplicate: Policy & { identityOf(candidate: Candidate): Identity } = {
  id: "read/duplicate",
  tools: ["read"],
  cross: true,
  identityOf: (candidate) => ({ kind: "content-hash", key: fingerprint(candidate.content) }),
  applies(candidate, context) {
    if (candidate.tool !== "read") return false;
    if (candidate.outcome === "failure") return false;
    if (context.all === undefined) return false;
    const self = fingerprint(candidate.content);
    // 有**更早**的同内容候选 ⇒ 本条是副本。
    return context.all.some(
      (other) => other.seq < candidate.seq && fingerprint(other.content) === self,
    );
  },
  decide() {
    return {
      policy: "read/duplicate",
      decision: {
        action: "drop",
        reason: "与更早的一份内容逐字节相同，保留最早一份",
      },
    };
  },
};

/**
 * `read/reread`：同一目标的后续读取字节完全相同 ⇒ 旧份 `drop`，新份保留。
 *
 * 与 `read/duplicate` 的区别：这里说的是"模型重读了同一份内容"（可能跨轮次），
 * 保留**新**份（旧份的轮次更早，已经被后续轮次盖过）；`duplicate` 保留**最早**份。
 *
 * `survivorSeq` 指向新份：gate 发现新份也在本计划里被删时会取消本条。
 */
export const readReread: Policy & {
  identityOf(candidate: Candidate): Identity;
  survivorOf(candidate: Candidate, all: readonly Candidate[]): number | undefined;
} = {
  id: "read/reread",
  tools: ["read"],
  cross: true,
  identityOf: (candidate) => ({ kind: "content-hash", key: fingerprint(candidate.content) }),
  survivorOf(candidate, all) {
    const self = fingerprint(candidate.content);
    return all.find((other) => other.seq > candidate.seq && fingerprint(other.content) === self)?.seq;
  },
  applies(candidate, context) {
    if (candidate.tool !== "read") return false;
    if (candidate.outcome === "failure") return false;
    if (context.all === undefined) return false;
    const self = fingerprint(candidate.content);
    // 有**更晚**的同内容候选 ⇒ 本条是旧份。
    if (!context.all.some((other) => other.seq > candidate.seq && fingerprint(other.content) === self)) {
      return false;
    }
    // **只处理"恰好两份相同内容"里的旧份**。
    //
    // 三份以上时交给 `read/duplicate`（它保留最早一份、删其余）：reread 若也删
    // 最早一份，就与 duplicate 抢幸存者，结果同 identity 内没有活副本，
    // gate 会把全部取消——等于白跑一遍还多写几条诊断。
    const same = context.all.filter((other) => fingerprint(other.content) === self);
    return same.length === 2 && candidate.seq === Math.min(...same.map((o) => o.seq));
  },
  decide() {
    return {
      policy: "read/reread",
      decision: {
        action: "drop",
        reason: "后续有字节相同的重读，保留新份",
      },
    };
  },
};

/**
 * `grep/miss`：围绕一次搜索、全部未命中的调用片段 ⇒ 先 `seal`，正文 `drop`。
 *
 * 判据是**结构化的**：结果文本里出现宿主 grep 的"无匹配"标记。
 * 不靠关键词猜测（"no match" / "0 results" 这类词在正常输出里也常见）。
 *
 * `seal` 带一句负面事实（"这个 pattern 在这个范围内没有命中"），
 * 让模型知道"搜过了、没有"，而不是再去搜一遍。
 */
export const grepMiss: Policy & { identityOf(candidate: Candidate): Identity | undefined } = {
  id: "grep/miss",
  tools: ["grep", "glob"],
  cross: true,
  identityOf: (candidate) => pathIdentityOf(candidate.args),
  applies(candidate) {
    if (candidate.tool !== "grep" && candidate.tool !== "glob") return false;
    if (candidate.outcome === "failure") return false;
    const text = textOf(candidate);
    // 空结果本身就是"未命中"的强信号（`textOf` 会过滤掉空串块，所以这里不能先判长度）。
    if (text.length === 0) return true;
    // 宿主的 grep 无匹配形态：明确写着没有匹配。
    return /^No (?:matches|files) found\.?$/im.test(text) || /^No results\.?$/im.test(text);
  },
  decide(candidate) {
    // 只解析一次：早先这里调了两遍 `parseArgsOf`。
    const pattern = firstStringField(candidate.args, ["pattern"])?.value;
    // 两种工具的语义不同，封存文本必须分开：`glob` 是"按模式找文件"，
    // 写成"搜索 pattern 没有命中"会让模型以为跑过内容搜索。
    const fact =
      candidate.tool === "glob"
        ? `按模式 ${pattern ?? "(未给出 pattern)"} 没有匹配到文件；不必重试同一查找`
        : `搜索 ${pattern ?? "(未给出 pattern)"} 在该范围内没有命中；不必重试同一搜索`;
    return {
      policy: "grep/miss",
      decision: {
        action: "seal",
        text: fact,
        reason: "搜索未命中，封存负面事实并移除正文",
      },
    };
  },
};

/** 跨候选策略表（按优先级）。 */
export const CROSS_CANDIDATE_POLICIES: readonly Policy[] = [readStale, readDuplicate, readReread, grepMiss];

export type { PolicyDecision };
