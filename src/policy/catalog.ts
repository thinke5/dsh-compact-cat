/**
 * 策略目录：把两张策略表（单候选 + 跨候选）摊平成"对某个工具可能适用哪些策略"。
 *
 * 为什么需要它：面板的「策略」tab 原本只能显示**这一条已经命中的**策略，
 * 用户看不到"这个工具还可能被哪些规则处理"。求值顺序在全表里，
 * 但表本身不是按工具索引的，所以这里做一层纯投影。
 *
 * 三条纪律：
 *
 * 1. **只读元数据，不跑 `applies()`**。目录要能在没有候选的情况下回答，
 *    而 `applies()` 需要带 `content` / `seq` 的真实候选；用假候选去试会在
 *    `read/stale` 这类"看别的候选"的策略上给出错误答案。
 * 2. **顺序即优先级**：单候选表在前、跨候选表在后——与触发层一致
 *    （`trigger.ts` 先跑 `planWithGate`，再对未被跨候选处理的候选跑 `resolvePolicy`）。
 * 3. **宿主注入**：`catalog.ts` 不能直接 import `cross-candidate.ts`，
 *    否则会把 `identity` / `survivor-gate` 拖进宿主侧依赖图。跨候选表由调用方传入，
 *    客户端模块通过动态 import 自己取。
 */
import { ALL_TOOLS, POLICIES, POLICY_VERSION, type Policy } from "./index.js";

/**
 * 策略目录路由路径：**唯一定义处**。
 *
 * 宿主路由（`host/policies-route.ts`）与客户端取数（`client/policies.ts`）都从这里取。
 * 早先三处各写一遍字符串——改一处忘改另一处就静默 404，而 404 在面板上表现为
 * "读取不到策略清单"，看着像路由没就绪。
 *
 * 放在 `policy/` 而不是 `host/`：客户端不能 import 宿主模块，而 `catalog.ts`
 * 两侧都允许依赖（它是纯函数层）。
 */
export const POLICIES_PATH = "/api/compact-cat/policies";

/** 目录里的一条策略。 */
export interface PolicyEntry {
  id: string;
  /** 适用工具；`["*"]` 表示不限工具。 */
  tools: readonly string[];
  /** 是否属于跨候选表（要看别的候选才能判定）。 */
  cross: boolean;
  /**
   * 是否必须过 survivor gate。
   *
   * 与 `cross` 不同：`read/stale` 是跨候选但豁免 gate（旧版本按设计丢弃）。
   */
  gated: boolean;
}

/** 目录快照。 */
export interface PolicyCatalog {
  /** 判定集合的版本；与 `POLICY_VERSION` 同源。 */
  version: number;
  /** 全部策略，按求值优先级排列。 */
  policies: PolicyEntry[];
}

function toolsOf(policy: Policy): readonly string[] {
  return policy.tools ?? [ALL_TOOLS];
}

function gatedOf(policy: Policy): boolean {
  // 口径：跨候选表里的策略都要过 gate，`exemptFromGate` 的例外（read/stale，
  // 它的旧版本按设计丢弃，gate 看到"同类没有活副本"会误取消）。
  const exempt = (policy as Policy & { exemptFromGate?: boolean }).exemptFromGate === true;
  if (exempt) return false;
  return policy.cross === true;
}

function entryOf(policy: Policy): PolicyEntry {
  return {
    id: policy.id,
    tools: [...toolsOf(policy)],
    cross: policy.cross === true,
    gated: gatedOf(policy),
  };
}

/**
 * 构造目录。`crossPolicies` 由调用方提供（见模块注释第 3 条）。
 *
 * 重复 id 会被合并为第一条——两张表出现同名策略必然是实现错误，
 * 但目录是只读展示，不值得为此抛错让整块面板消失。
 */
export function buildCatalog(crossPolicies: readonly Policy[] = []): PolicyCatalog {
  const seen = new Set<string>();
  const policies: PolicyEntry[] = [];
  for (const policy of [...POLICIES, ...crossPolicies]) {
    if (seen.has(policy.id)) continue;
    seen.add(policy.id);
    policies.push(entryOf(policy));
  }
  return { version: POLICY_VERSION, policies };
}

/** 该策略是否适用于这个工具（`"*"` 恒适用）。 */
export function appliesToTool(entry: PolicyEntry, tool: string | undefined): boolean {
  if (tool === undefined || tool.length === 0) return false;
  return entry.tools.includes(ALL_TOOLS) || entry.tools.includes(tool);
}

/**
 * 某工具可能适用的策略，按优先级排列。
 *
 * 工具未知（条目是子调用、或结果事件上没有工具名）时返回空数组——
 * 宁可少显示，也不要把"全部策略"冒充成"该工具的适用策略"。
 */
export function policiesForTool(catalog: PolicyCatalog, tool: string | undefined): PolicyEntry[] {
  return catalog.policies.filter((entry) => appliesToTool(entry, tool));
}
