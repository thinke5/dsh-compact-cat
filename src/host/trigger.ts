/**
 * 触发层：把一次 pass 的完整流程接到宿主 agent 的生命周期上。
 *
 * 唯一写入点是 `agent/turn-stopping`（serial、awaited、在 `turn/end` 之前 ⇒ 轮次仍打开）。
 *
 * ⚠️ 三条硬纪律（M0 实测，违反任一条都会损坏会话或让整轮失败）：
 * 1. **`turn-stopping` 没有 per-listener containment**：抛错会冒泡到 `turn()` 的 catch，
 *    让整轮以 error 结束。⇒ 全部逻辑包 try/catch，异常只写诊断。
 * 2. **返回值有语义**：serial 里返回任何非 `null/false/undefined` 的值会让
 *    serial **提前 bail、后续监听器不再执行**。⇒ 监听器必须返回 `undefined`。
 * 3. **`agent/turn-stopping` 不是每轮一次**：条件是 `turnEnds !== null &&
 *    inbox.nextStep.length === 0`。监听器内 steer 会让它再触发一次。⇒ 幂等。
 *
 * 宿主能力全部通过 `TriggerDeps` 注入，所以可以脱离 DSH 直接测。
 */
import { selectCandidates, type Candidate, type CandidateEvent } from "../policy/candidate.js";
import { buildPathWriteIndex, type WriteScanEvent } from "../policy/write-index.js";
import { resolvePolicy, POLICY_VERSION } from "../policy/index.js";
import { planWithGate } from "../policy/gated-plan.js";
import { cancelledReason } from "../policy/survivor-gate.js";
import { toPlannedEdits, ledgerActionOf } from "../executor/plan.js";
import { validatePlan, createBreaker, type GuardEvent, type PlannedEdit } from "../guard/index.js";
import { executePass, type ExecutorDeps } from "../executor/index.js";
import { makeHandle } from "../ledger/hash.js";
import type { SessionDiagnostics, SkipReason } from "./diagnostics.js";

/** 触发层需要的宿主能力。 */
export interface TriggerDeps {
  sessionId: string;
  /** 完整事件序列（日志顺序）。 */
  events(): readonly GuardEvent[];
  /** 当前 surface 节点 seq（模型可见顺序）。 */
  surface(): readonly number[];
  /** 受保护头（surface 节点 0 的 system/message）seq。 */
  protectedHead(): number | undefined;
  /** 宿主 token 计量：`measure(session)` 的最小形状。 */
  measure(): { totalTokens: number; nodes: readonly { seq: number; tokens: number; heuristicTokens: number }[] };
  /** 估算一条消息的 heuristic token（占位用）。 */
  estimateMessage(message: unknown): number;
  /** 当前压力 / 上下文窗口；两者都可能缺席。 */
  pressureRatio(): number | undefined;
  /** 账本是否可写。 */
  ledgerWritable(): boolean;
  /**
   * 同一路径在此之后是否有**成功**写入（`read/stale` 用）。
   *
   * 由宿主侧预计算：策略层不该自己解析调用序列。未提供时 `read/stale` 不生效。
   */
  pathWrittenAfter?: (path: string, afterSeq: number) => boolean;
  /** 执行器（批量 append + flush + 账本）。 */
  executor: ExecutorDeps;
  diagnostics: SessionDiagnostics;
  /** 记一条宿主侧诊断（`diag.log`）。 */
  trace(message: string): void;
}

/** 触发层配置（来自插件设置）。 */
export interface TriggerConfig {
  enabled: boolean;
  keepRecentTurns: number;
  minTokens: number;
  minGainTokens: number;
  maxEditsPerPass: number;
  urgentRatio: number;
  /**
   * 是否启用跨候选策略（`read/stale`、`read/duplicate`、`read/reread`、`grep/miss`）。
   *
   * 它们会产出 `drop` / `seal` —— 内容真的从模型可见上下文里消失。
   * 单独开关：出问题时能只关掉删除类策略，保留占位压缩。
   */
  crossCandidate: boolean;
}

/** 一次 pass 的结果（供调用方与测试断言）。 */
export interface PassOutcome {
  reason?: SkipReason;
  edits: number;
  freedTokens: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 跑一次 pass。
 *
 * 流程（计划 §4.1）：前置判定 → 一次 `measure` → 纯函数算计划 → guard 预校验 →
 * 一次批量提交 → 一次 flush。失败一律保留原文。
 */
export async function runPass(
  deps: TriggerDeps,
  config: TriggerConfig,
  turn: number,
): Promise<PassOutcome> {
  const { diagnostics, sessionId } = deps;

  // ── 前置判定 ──────────────────────────────────────────────────
  if (!config.enabled) return { reason: "disabled", edits: 0, freedTokens: 0 };
  if (diagnostics.disabled(sessionId)) {
    return { reason: "breaker-tripped", edits: 0, freedTokens: 0 };
  }

  let events: readonly GuardEvent[];
  let surface: readonly number[];
  try {
    events = deps.events();
    surface = deps.surface();
  } catch (error) {
    diagnostics.error(sessionId, turn, messageOf(error));
    return { reason: "error", edits: 0, freedTokens: 0 };
  }

  // ── 一次 measure ─────────────────────────────────────────────
  let measured: ReturnType<TriggerDeps["measure"]>;
  try {
    measured = deps.measure();
  } catch (error) {
    // 计量失败不写：门禁依赖它，估算会让"越压越贵"判断失真。
    diagnostics.error(sessionId, turn, `token 计量失败：${messageOf(error)}`);
    return { reason: "error", edits: 0, freedTokens: 0 };
  }
  if (measured.totalTokens < config.minTokens) {
    diagnostics.skip(sessionId, turn, "below-min-tokens", `${measured.totalTokens} < ${config.minTokens}`);
    return { reason: "below-min-tokens", edits: 0, freedTokens: 0 };
  }

  const heuristicOf = new Map<number, number>();
  for (const node of measured.nodes) heuristicOf.set(node.seq, node.heuristicTokens);

  // ── 纯函数算计划 ─────────────────────────────────────────────
  const candidates = selectCandidates(events as readonly CandidateEvent[], config.keepRecentTurns);
  if (candidates.length === 0) {
    diagnostics.skip(sessionId, turn, "no-candidates");
    return { reason: "no-candidates", edits: 0, freedTokens: 0 };
  }

  const bySeq = new Map<number, GuardEvent>();
  for (const event of events) bySeq.set(event.seq, event);
  const candidateBySeq = new Map<number, Candidate>();
  for (const candidate of candidates) candidateBySeq.set(candidate.seq, candidate);

  // `read/stale` 需要"同一路径之后有没有成功写入"。宿主没提供注入时（`deps` 里可缺省），
  // 由触发层自己从事件序列建索引——一次扫描，之后按 (path, seq) 查。
  //
  // 抽成变量而不是就地调用：策略层会对**每条** read 候选问一次，逐次全量扫事件
  // 会让 pass 退化成 O(n²)。
  const pathWrittenAfter = deps.pathWrittenAfter ?? buildPathWriteIndex(events as readonly WriteScanEvent[]);

  // ── 跨候选策略 + survivor gate ───────────────────────────────
  // 与单候选策略**互斥**：一条候选只由一个策略处理，避免 placeholder 与 drop 打架。
  const crossDecided = new Set<number>();
  const crossEdits: PlannedEdit[] = [];
  let crossFreed = 0;
  let crossAction: "drop" | "seal" | undefined;
  if (config.crossCandidate) {
    const plan = planWithGate(candidates, {
      // 句柄与 token **按候选提供**：`read/stale.decide()` 用它们构造占位。
      // 早先在这里塞一个全局 `handle` / `tokens`，等于让每条占位都写同一个句柄、
      // 都声称同样的 token 数——面板上看着像真值，其实是伪造的。
      handleOf: (seq) => makeHandle(sessionId, seq),
      tokensOf: (seq) => heuristicOf.get(seq) ?? 0,
      pathWrittenAfter,
      maxEditsPerPass: config.maxEditsPerPass,
      // 保留窗口内的 surface 节点也要参与 gate：它们是活副本。
      liveCopies: surface
        .filter((seq) => !candidateBySeq.has(seq))
        .flatMap((seq) => {
          const data = bySeq.get(seq)?.data;
          if (!isRecord(data)) return [];
          const message = data.message;
          const content = isRecord(message) ? message.content : undefined;
          return Array.isArray(content) ? [{ seq, content }] : [];
        }),
    });
    // gate 取消项：**独立终态**，不进 defer、不参与写入，
    // 也**不能再走单候选策略**——否则取消完又被 placeholder 压一次，
    // gate 的裁决就白做了（"只取消、不修补"变成"取消后换个方式删"）。
    for (const cancelled of plan.cancelled) {
      crossDecided.add(cancelled.decision.seq);
      diagnostics.skip(
        sessionId,
        turn,
        "gate-cancelled",
        `#${cancelled.decision.seq} ${cancelledReason(cancelled.verdict)}`,
      );
    }
    const built = toPlannedEdits(plan.kept, {
      sessionId,
      handleOf: (seq) => makeHandle(sessionId, seq),
      estimate: (content) => deps.estimateMessage({ role: "tool", content }),
      originalTokensOf: (seq) => heuristicOf.get(seq) ?? 0,
      dataOf: (seq) => {
        const data = bySeq.get(seq)?.data;
        return data !== undefined && isRecord(data) ? data : undefined;
      },
      candidateOf: (seq) => candidateBySeq.get(seq),
    });
    for (const edit of built.edits) crossDecided.add(edit.seq);
    crossEdits.push(...built.edits);
    crossFreed = built.freedTokens;
    // 记录这批删除类动作的种类（drop 优先于 seal：墓碑更"重"）。
    for (const gated of plan.kept) {
      const action = ledgerActionOf(gated.decision);
      if (action === "drop") crossAction = "drop";
      else if (action === "seal" && crossAction !== "drop") crossAction = "seal";
    }
  }

  const edits: PlannedEdit[] = [...crossEdits];
  let freedTokens = crossFreed;
  // 单候选路径的**剩余额度**：跨候选已经用掉一部分。
  //
  // 早先这里完全没有上限，把候选全塞进一批交给 guard；guard 第 10 项看到
  // `edits.length > maxEditsPerPass` 就整批拒绝，于是这种会话**每一轮**都是
  // `guard-rejected`，连续两次后熔断停用压缩——表现是"开了压缩，一片安静"。
  const remaining = Math.max(0, config.maxEditsPerPass - crossEdits.length);
  const single: PlannedEdit[] = [];
  for (const candidate of candidates) {
    // 已被跨候选策略处理的不再走单候选策略（互斥）。
    if (crossDecided.has(candidate.seq)) continue;
    const event = bySeq.get(candidate.seq);
    if (event === undefined || !isRecord(event.data)) continue;
    const originalTokens = heuristicOf.get(candidate.seq) ?? 0;
    const tool = typeof bySeq.get(candidate.callSeq)?.data?.name === "string"
      ? (bySeq.get(candidate.callSeq)?.data?.name as string)
      : "tool";
    const decision = resolvePolicy(candidate, {
      handle: makeHandle(sessionId, candidate.seq),
      tool,
      tokens: originalTokens,
    });
    if (decision.decision.action !== "placeholder") continue;
    const placeholderContent = decision.decision.content;
    const placeholderTokens = deps.estimateMessage({ role: "tool", content: placeholderContent });
    single.push({
      seq: candidate.seq,
      callSeq: candidate.callSeq,
      handle: makeHandle(sessionId, candidate.seq),
      policy: decision.policy ?? "unknown",
      originalData: event.data,
      originalContent: candidate.content,
      originalTokens,
      placeholderContent,
      placeholderTokens,
    });
  }
  // 尾部优先：`candidates` 是 seq 升序，靠后的（模型刚用过的）更有用，
  // 所以超出额度时按 seq 降序取前 N 条，再恢复升序交给执行器。
  //
  // 额度充足时截断不动任何东西——与"全取"等价，不改变既有行为。
  const chosen =
    single.length <= remaining
      ? single
      : [...single].sort((a, b) => b.seq - a.seq).slice(0, remaining).sort((a, b) => a.seq - b.seq);
  edits.push(...chosen);
  for (const edit of chosen) freedTokens += edit.originalTokens - edit.placeholderTokens;

  if (edits.length === 0) {
    diagnostics.skip(sessionId, turn, "no-candidates", "策略层没有产出可压的条目");
    return { reason: "no-candidates", edits: 0, freedTokens: 0 };
  }

  // ── guard 预校验（全有或全无）────────────────────────────────
  const guard = validatePlan(
    edits,
    {
      events,
      surface,
      protectedHead: deps.protectedHead(),
      ledgerWritable: deps.ledgerWritable(),
      freedTokens,
      hostCompactionOpen: false,
    },
    {
      minGainTokens: config.minGainTokens,
      maxEditsPerPass: config.maxEditsPerPass,
      urgentRatio: config.urgentRatio,
      pressureRatio: deps.pressureRatio(),
    },
  );
  if (!guard.ok) {
    const first = guard.failures[0];
    const reason: SkipReason =
      first?.check === 12 ? (first.reason.includes("轮次") ? "turn-closed" : "host-compaction-open")
      : first?.check === 11 ? "ledger-refusing"
      : first?.check === 9 ? "below-min-gain"
      : "guard-rejected";
    diagnostics.skip(
      sessionId,
      turn,
      reason,
      guard.failures.map((f) => `[${f.check}]${f.seq === undefined ? "" : `#${f.seq}`} ${f.reason}`).join("；"),
    );
    return { reason, edits: 0, freedTokens: 0 };
  }

  // ── 一次批量提交 + 一次 flush ────────────────────────────────
  // 账本动作：跨候选策略产出的编辑是删除类（墓碑 / 封存），单候选是占位。
  // 混批时按"有删除类"记，避免账本把墓碑记成占位（恢复时行为会不同）。
  const batchAction = crossEdits.length > 0 ? (crossAction ?? "drop") : "placeholder";
  const result = await executePass(edits, deps.executor, {
    policyVersion: POLICY_VERSION,
    turn,
    action: batchAction,
  });
  if (!result.landed) {
    diagnostics.skip(sessionId, turn, result.reason?.includes("账本不可写") ? "ledger-refusing" : "error", result.reason);
    return { reason: "error", edits: 0, freedTokens: 0 };
  }
  diagnostics.pass(sessionId, turn, result.edits.length, freedTokens);
  return { edits: result.edits.length, freedTokens };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 每个会话一个 breaker（连续两次 guard 失败即停用）。 */
const breakers = new Map<string, ReturnType<typeof createBreaker>>();

/** 记一次 guard 失败；触发熔断时停用该会话压缩。 */
export function noteGuardFailure(deps: TriggerDeps, turn: number): boolean {
  const existing = breakers.get(deps.sessionId) ?? createBreaker();
  breakers.set(deps.sessionId, existing);
  const tripped = existing.fail();
  if (tripped) {
    deps.diagnostics.disable(deps.sessionId, "breaker-tripped");
    deps.diagnostics.skip(deps.sessionId, turn, "breaker-tripped");
    deps.trace(`会话 ${deps.sessionId} 连续两次预校验失败，已停用压缩`);
  }
  return tripped;
}

/** 记一次成功，清零 breaker 计数。 */
export function noteGuardSuccess(sessionId: string): void {
  breakers.get(sessionId)?.success();
}

/** 清理会话状态（`agent/disposed`）。 */
export function forgetSession(sessionId: string): void {
  breakers.delete(sessionId);
}
