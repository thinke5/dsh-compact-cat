/**
 * 一期上下文树的领域模型。
 * 这里只描述“模型可见上下文里有哪些条目、各占多少”，不含任何压缩动作。
 */

/** 条目类别。call 是工具调用（如 run_code），sub 是它的子调用（如 read）。 */
export type ItemKind = "user" | "inject" | "assistant" | "call" | "sub" | "compaction";

/** 不进入模型可见上下文的纯信息事件；仅用于统计与详情展示。 */
export type InfoKind = "job";

/** 回溯句柄指向的会话事件。 */
export interface ItemRef {
  /** 会话事件序号；压缩后仍可按它读回原文。 */
  seq: number;
  callId?: string;
  subCallId?: string;
}

export interface TokenCount {
  input: number;
  output: number;
}

/** 当前仍在模型可见上下文中的一段。 */
export interface VisibleSegment {
  ref: ItemRef;
  text: string;
  tokens: TokenCount;
  isError: boolean;
}

/** 被 replace 遮蔽的一段：仍在会话日志里，只是模型看不见了。 */
export interface ShadowedSegment {
  ref: ItemRef;
  tokens: TokenCount;
  isError: boolean;
}

export interface ContextItem {
  /** 同一父调用下唯一；子调用必须带父调用前缀。 */
  id: string;
  ref: ItemRef;
  kind: ItemKind | InfoKind;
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

/** 策略判定。一期只用到 keep 与 defer。 */
export type Decision = { action: "keep"; reason: string } | { action: "defer"; reason: string };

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
  /** 该条目命中的策略判定，便于不依赖列表也能解释。 */
  decision?: string;
  tokens: TokenCount;
}
