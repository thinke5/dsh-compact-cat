/**
 * 一期上下文树的领域模型。
 * 这里只描述“模型可见上下文里有哪些条目、各占多少”，不含任何压缩动作。
 */

/** 条目类别。call 是工具调用（如 run_code），sub 是它的子调用（如 read）。 */
export type ItemKind = "user" | "inject" | "assistant" | "call" | "sub" | "compaction";

/** 回溯句柄指向的会话事件。 */
export interface ItemRef {
  /** 会话事件序号；压缩后仍可按它读回原文。 */
  seq: number;
  callId?: string;
  subCallId?: string;
}

/**
 * 一段占用的 token 数。
 *
 * 只有 `input`：这里的口径是"进入模型可见上下文占多少"，结果 token 单独记在
 * `ContextItem.resultTokens` 上。曾有一个恒为 0 的 `output` 字段，已删除。
 */
export interface TokenCount {
  input: number;
}

/** 被 replace 遮蔽的一段：仍在会话日志里，只是模型看不见了。 */
export interface ShadowedSegment {
  ref: ItemRef;
  tokens: TokenCount;
  isError: boolean;
}

/**
 * 一段被压缩掉的原文最终是怎么处理的：摘录（`extract`）、直接剪掉（`prune`），
 * 还是已经恢复回原文（`restored`）。
 *
 * `restored` 必须单列：恢复也是一次 replace，"后写为准"会把恢复后的节点仍标成
 * `prune`，界面上就成了"原文已删除"，而它其实已经回来了。
 * 与 `events.ts` 的 `Fate` 同义，这里再声明一次是为了不让领域类型依赖事件解析层。
 */
export type ItemFate = "extract" | "prune" | "restored";

export interface ContextItem {
  /** 同一父调用下唯一；子调用必须带父调用前缀。 */
  id: string;
  ref: ItemRef;
  kind: ItemKind;
  /** 子调用或工具名，如 run_code / read / edit。 */
  tool?: string;
  /** 一行签名，例如 "read src/a.ts"。 */
  label: string;
  visible: boolean;
  tokens: TokenCount;
  /** 结果部分的 token；调用类条目用于展示“结果占用”。 */
  resultTokens?: number;
  isError?: boolean;
  /** 助手消息只有工具调用、没有正文：行按弱化样式渲染。 */
  toolCallOnly?: boolean;
  /** 已发生压缩（replace）时列出被遮蔽的原文。 */
  shadowed?: ShadowedSegment[];
  /** 调用类条目：结果被替换后保存被遮蔽的那一段。 */
  resultShadowed?: ShadowedSegment;
  /** 调用本身被压缩掉时的处理结果；未被压缩则缺省。 */
  fate?: ItemFate;
  /** 结果被压缩掉时的处理结果（调用本身仍可见）；未被压缩则缺省。 */
  resultFate?: ItemFate;
  /** 命中的策略与判定；一期恒为 noop/keep → defer。 */
  policy?: ItemDecision;
  children: ContextItem[];
}

export interface TurnNode {
  turn: number;
  /** 首条用户消息的一行摘要。 */
  note: string;
  openTokens: number;
  items: ContextItem[];
  /** 本轮新增的模型可见 token。 */
  grewTokens: number;
  closeTokens: number;
}

export interface SessionMeta {
  id: string;
  title: string;
  provider?: string;
  model?: string;
  contextWindow?: number;
}

export interface SystemCost {
  /** 系统提示词 token。 */
  tokens: number;
  /** 最近一次 request/header 声明的工具 schema 成本。 */
  tools: { name: string; tokens: number }[];
}

export interface DeferStat {
  /** 判定为 defer 的条目数与 token 合计；一期没有任何压缩，等于“未覆盖”的候选。 */
  count: number;
  tokens: number;
  byTool: { tool: string; count: number; tokens: number }[];
}

export interface TrajectorySnapshot {
  session: SessionMeta;
  system: SystemCost;
  turns: TurnNode[];
  /** 会话中已加载轮次的轮数。 */
  turnCount: number;
  /** 窗口之前还有多少轮未加载。 */
  earlierTurns: number;
  compactions: number;
  stats: {
    calls: number;
    subs: number;
    items: number;
    /** 已加载部分末尾，模型可见上下文的累计 token。 */
    totalTokens: number;
  };
  defer: DeferStat;
  /** token 计量口径：宿主计量或字符估算。 */
  measurement: "meter" | "estimate";
}

/**
 * 策略判定。
 *
 * 一期只有 `keep` / `defer`；二期补上策略层真正产出的动作。
 * **只加二期真正产出的动作**：`reinject` / `diff` / `summarize` 不进类型
 * （对应范围已砍；类型蔓延是范围膨胀的早期信号）。
 *
 * 与 `src/policy/index.ts` 的 `Decision` **同形**——投影层不依赖策略层，
 * 所以这里再声明一次。两者必须保持一致，由 `tests/policy/decision-parity.test.ts`
 * 在类型层面长期守住（M2/M4 各漂移过一次，都是被这条测试抓到的）。
 */
export type Decision =
  | { action: "keep"; reason: string }
  | { action: "placeholder"; content: unknown[]; reason: string }
  | { action: "drop"; reason: string }
  | { action: "seal"; text: string; reason: string }
  | { action: "defer"; reason: string };

export interface ItemDecision {
  policy: string;
  decision: Decision;
}

export interface DetailView {
  kind: string;
  label: string;
  /** 参数原文（JSON 字符串或结构化文本），缺失时不展示。 */
  arguments?: string;
  /** 仍可见的结果原文（渲染结果）。 */
  result?: string;
  /** 被压缩掉的原文（渲染结果保留它读回的内容）；只按需返回。 */
  shadowed?: string;
  /** 结果进入模型上下文前的原始形态：参数对象、结果内容块结构。 */
  resultRaw?: string;
  /** 原始事件 JSON。 */
  raw?: string;
  /** 该条目的 token 占用；恒为字符估算（详情不走宿主计量）。 */
  tokens: TokenCount;
}
