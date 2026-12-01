# Compact Cat 实施计划：上下文轨迹查看与按轮压缩

> 状态：需求讨论稿，尚未开始编码。
> UI 参考：`.tmp/preview/index.html`（压缩轨迹 · 上下文占用树）。
> 依据：已安装 DSH 0.2.2-rc.5 的源码与文档。标注“未验证”的结论在动手前要先做 spike 确认。

## 0. 目标与非目标

**目标**

- 一期：在 DSH 右侧栏提供“压缩轨迹”tab，按“轮次 → 工具 / 上下文注入 → 子调用”的树形结构查看当前会话模型可见的历史上下文，以及每一项占多少 token。同时把“某个工具或子工具是否压缩、怎么压缩”抽象成策略接口，接口先预留，不实现任何压缩。
- 二期：每轮结束后按策略压缩本轮上下文；UI 上能看到每一项命中了哪条策略、压缩前后的差异，能查看某个工具的全部策略，并尽量支持在 UI 上直接调整。
- 贯穿两期的硬性要求：**可回溯**。丢弃、占位、摘要、改写为 diff 等一切压缩操作，都必须能找回原始信息。人能在 UI 上找回，模型也能在会话中找回（见 §3.3）。

**非目标（本计划范围外）**

- 前缀缓存命中率、费用优化：二期只追求“注意力更集中”，费用问题以后再处理（见 §6）。
- 递归展开子 agent 会话的完整树：一期只显示父会话里的调用和结果，并提供跳转到子会话的入口。
- 替代宿主原版的压力压缩：原版的阈值压缩、溢出压缩、`/compact` 继续作为兜底。

## 1. 术语表

| 术语 | 含义 |
| --- | --- |
| 轮次（turn） | 从 `turn/start` 到 `turn/end`，对应一条用户输入引发的全部 step |
| 步（step） | 一次 LLM 请求及其产出的工具调用 |
| 工具调用（call） | `tool/call` 与对应的 `tool/result`，例如 `run_code` |
| 子调用（sub） | PTC 程序内部发起的宿主工具调用（`tool/ptc-dispatch*`），例如 `read`、`grep`、`edit`、`bash` |
| 上下文注入（inject） | `source.kind` 不是 `user` 的 `user/message`，例如 `agent-instructions`、`runtime-context`、`skill-catalog`、`time-context` |
| 上下文条目（ContextItem） | 投影后进入模型可见上下文的最小单元：用户消息、注入、助手输出、工具调用、工具结果、子调用结果 |
| 起点可见（carry） | 本轮开始时模型已经能看到的量，即系统提示词、工具 schema 与历史内容之和 |
| 策略（Policy） | 对一类条目给出“保留 / 如何压缩”判定的规则，附带可读理由 |
| 判定（Decision） | 策略对单个条目的输出，见 §2.4 |
| 占位（placeholder） | 压缩后留在上下文里替代原文的短文本，必须带回溯句柄 |
| 回溯句柄（recall handle） | 指向原文的稳定标识，格式为 `cc:<sessionId 短码>:<seq>[/<subCallId>]`，指向会话日志中的原始事件 |
| 墓碑（tombstone） | 判定为 `drop` 后留下的一行最小占位，只有类别和句柄，没有内容 |
| 压缩记录（CompactionRecord） | 每次压缩操作写入的审计事件，记录原文位置、策略、内容哈希，见 §3.3 |
| 活跃文件（active file） | 二期定义：最近 N 轮内被读过或改过的文件，N 由配置 `activeFiles.windowTurns` 决定，默认 1（§3.4.1） |

## 2. 一期：上下文轨迹查看

### 2.1 需求

1. 右侧栏注册一个“压缩轨迹”tab，展示**当前会话**的上下文树：
   - 第一层是轮次，显示序号、首条用户消息摘要、本轮新增 token、可压缩候选 token。
   - 第二层是本轮的用户消息、上下文注入、助手输出、工具调用。
   - 第三层是工具的子调用（`read`、`grep`、`edit` 等）及其结果。
   - 每轮开头一行“起点可见 = 系统提示词 + 工具 schema + 历史”。
   - 已经发生过的压缩（宿主 `compaction/*`、`surfaceOp: replace`）作为“压缩点”节点显示，并标出被替换的范围。被遮蔽的原始条目仍然列出（灰显），可以查看原文。这是可回溯在一期就要做到的部分。
2. 顶部统计：轮次数、工具调用数（程序 / 子调用）、上下文条目数、累计新增 token、压缩次数。
3. 详情区分 4 个 tab：
   - 详情：位置、占用、callId、是否报错、占窗口比例，以及**策略判定**（一期固定显示“未配置策略”）。
   - 参数：结构化展示参数，`run_code` 另外显示代码。
   - 原始 JSON：会话事件原文。
   - 结果：当前模型可见的结果；如果已被压缩，另外显示原文（从日志读取）。
   右侧栏宽度不够放两栏，所以详情使用“放大详情”弹层（`dialog`）或在列表下方展开，沿用预览里 390px 窄屏的布局（`mobile-tune.css`、`inspector-390.png`）。
4. 交互：展开 / 折叠全部、紧凑 / 舒适、累计消耗 / 当前占用两种计量。白天 / 黑夜不单独做，跟随宿主主题 token。
5. 会话进行中要能增量刷新，至少在每轮结束时刷新一次。
6. 子 agent：父会话里显示为一次普通工具调用和结果，额外给出“打开子会话”入口。
7. 约束（来自 AGENTS.md）：
   - 原文只在用户展开详情时按需拉取。
   - 原文一律按文本渲染，不当作 HTML。
   - React 和 UI 基础组件使用宿主提供的那一份。
   - 卸载时清理掉全部 slot 和订阅。

### 2.2 数据来源

DSH 自带的“轨迹”由 `@deepseek-ai/dsh-client-ui-trajectory` 实现，挂在 `conversation.view` slot 上。它通过 `ctx.uiConversation.binding(id)` 和 `ctx.sessions.binding(id).session.loadOlder()` 取数，服务端对应 `ctx.sessionController` 的 `page`/`events`/`follow`。

本插件需要的是**投影后的上下文条目和 token 计量**，而不是逐事件的时间线。两种做法：

| 方案 | 做法 | 优点 | 风险 |
| --- | --- | --- | --- |
| A（倾向） | host 端读取会话事件，在纯函数里投影成 `TrajectoryModel`；通过 `ctx.sessionProjections` 的 `wire.view` 或一个 `@Remote` 方法下发；原文另有方法按 seq 拉取 | 投影逻辑只有一份，可单测；客户端很轻；`practices.md` 也推荐这样做 | 第三方插件能否生成 Typert 产物**未验证** |
| B（兜底） | 客户端注入 `sessions`，直接分页读事件，在浏览器里投影 | 不依赖 host RPC | 长会话要全量拉取；client 端方法签名**未验证** |

两种方案共用同一个纯函数 `projectTrajectory(events) → TrajectoryModel`，差别只在它运行在哪一端。因此先写投影函数并完成测试，取数通道最后再接。

### 2.3 数据形状（先定形状，再写逻辑）

```ts
// 只描述形状，具体字段以实现时的 spike 结果为准
type ItemKind = "user" | "inject" | "assistant" | "call" | "sub" | "compaction";

interface ContextItemRef {
  sessionId: string;
  seq: number;          // 会话事件序号，用于按需拉取原文
  turn: number;
  callId?: string;
  subCallId?: string;   // PTC 子调用
  parentId?: string;
}

interface ContextItem {
  id: string;           // 子调用必须带父调用前缀（预览里踩过同名 id 的坑）
  ref: ContextItemRef;
  kind: ItemKind;
  tool?: string;        // run_code / read / grep / edit …
  label: string;        // 一行签名，如 "read src/a.ts"
  tokens: { input: number; output: number };
  resultTokens?: number;
  isError?: boolean;
  visible: boolean;     // 当前是否仍在模型可见上下文中（可能已被 replace 遮蔽）
  replacedBy?: number;  // 遮蔽它的 replace 事件 seq
  children: ContextItem[];
}

interface TurnNode {
  turn: number;
  note: string;
  openTokens: number;
  closeTokens: number;
  items: ContextItem[];
}

interface TrajectoryModel {
  session: { id: string; title: string; model: string; window: number };
  system: { tokens: number; tools: { name: string; tokens: number }[] };
  turns: TurnNode[];
  compactions: number;
}
```

- 列表只携带元数据和签名。参数原文、结果原文、事件 JSON 都通过 `ref.seq` 按需拉取。
- token 优先使用事件里的 `usage` 或 `tokenMeter`，没有时退回字符估算，并在 UI 上标注为“估算”。

### 2.4 预留的压缩策略接口（一期只定接口，不实现）

```ts
type Decision =
  | { action: "keep"; reason: string }
  | { action: "placeholder"; text: string; reason: string }       // 原文换成占位
  | { action: "reinject"; path: string; ranges?: Range[]; reason: string } // 占位 + 每轮注入最新内容
  | { action: "diff"; files: string[]; reason: string }            // 修改类：只保留记录 + diff
  | { action: "summarize"; reason: string }                        // 交给 LLM 摘要（以后再说）
  | { action: "drop"; reason: string }
  | { action: "defer"; reason: string };  // 没有策略能确定处理方式，留给模型兜底裁决（§6.1）；兜底关闭时等同 keep

interface PolicyContext {
  item: ContextItem;
  turn: TurnNode;
  later: ContextItem[];   // 后续条目，用来判断“是否已被覆盖”
  activeFiles: ReadonlySet<string>;
}

interface CompactionPolicy {
  id: string;             // 例如 "read/reinject"
  title: string;
  description: string;
  appliesTo: { tool: string; parentTool?: string }[]; // 工具与子工具，"*" 表示通配
  decide(ctx: PolicyContext): Decision;               // 纯函数，不做 IO
}

interface PolicyRegistry {
  list(): CompactionPolicy[];
  forTool(tool: string, parentTool?: string): CompactionPolicy[]; // 按优先级排序
  resolve(ctx: PolicyContext): { policy: CompactionPolicy; decision: Decision };
}
```

- 判定只决定“上下文里换成什么”，**不能决定原文是否保留**。原文永远保留在会话日志里，执行器会给每个非 `keep` 判定自动附上回溯句柄（§3.3）。所以 `drop` 的含义是“上下文里只留墓碑”，而不是“删除”。
- 没有任何策略命中，或者命中的策略也拿不准时，判定为 `defer`，而不是直接 `keep`。这样“未覆盖的候选”可以被单独统计，UI 上能看到哪些工具还缺策略；以后打开模型兜底（§6.1）时，这些候选就是它的输入。
- 一期只注册一条兜底策略 `noop/keep`，判定恒为 `keep`，理由是“一期未启用压缩”。UI 的“策略判定”栏显示策略 id 和理由。
- `decide` 必须是纯函数，执行（写入 replace、注入）放在别处，所以接口能离线单测，也能在 UI 上做“预演”。
- 预览中的 `compactable()` 启发式（失败的结果保留、成功的写入回执可丢、检索结果视后续读取覆盖情况）作为二期首批策略的输入，一期不接入。

### 2.5 一期任务拆分与验收

| # | 任务 | 验收 |
| --- | --- | --- |
| 1.0 | Spike：确认会话事件读取通道（方案 A 的 Remote 或 projection；不行则走方案 B），确认右侧栏 tab 的两步注册（`sidebarRightTabs.register` + `sidebar.right.pane.tab`；现有骨架只做了第二步） | 一份结论写进 WORK_LOG；空 tab 在当前 GUI 中出现 |
| 1.1 | 从 `.tmp/session.jsonl` 裁出一份脱敏的小样本，放到 `tests/fixtures/` | 能覆盖注入、run_code、子调用、报错、edit 这几类 |
| 1.2 | 纯函数 `projectTrajectory` + 测试：先写失败的测试（轮次数、子调用归属、注入识别、replace 遮蔽、被遮蔽原文可定位、token 合计） | `pnpm test` 通过 |
| 1.3 | 策略接口、`PolicyRegistry`、`noop/keep`，以及回溯句柄的格式与解析 + 测试 | 每个条目都能解析出判定；句柄往返解析不变 |
| 1.4 | 取数通道：列表接口 + 按 seq 取原文的接口 | 在真实会话里能拿到模型与原文 |
| 1.5 | 客户端 UI：树、统计、详情 tab、弹层、紧凑/舒适、展开/折叠，跟随宿主主题 | 在当前 GUI 刷新后验证白天/黑夜两种主题和窄宽度下的效果 |
| 1.6 | 增量刷新（至少每轮结束刷新一次）与卸载清理 | 进行中的会话能看到新轮次；禁用插件后不残留 slot |
| 1.7 | `pnpm check` 全绿，并更新 README、WORK_LOG | 门禁结果记入 WORK_LOG |

## 3. 二期：按轮压缩与策略可视化

### 3.1 需求

1. **每轮结束后压缩本轮**：一轮结束、agent 空闲时，对本轮的条目逐个跑 `PolicyRegistry.resolve`，执行非 `keep` 的判定。
2. **UI 上看策略**：
   - 每个条目显示命中的策略、判定，以及压缩前和压缩后的原文对照。
   - 选中一个工具时，列出适用于它的全部策略（按优先级），并标明哪条生效。
   - 有一个策略总览页：工具 × 策略矩阵。
3. **在 UI 上调整策略（尽力而为）**：按工具切换启用的策略、调整参数（如 §3.4.1 的预算项、占位模板、diff 上限）。调整后先在当前会话上**预演**，可以看到哪些条目会变、能省多少 token，确认后才保存。
4. **目标是注意力集中**：不考虑前缀缓存失效带来的费用。

### 3.2 执行机制（基于已确认的宿主能力）

- **触发**（参照 Live Compact，§7）：
  - 主路径是 `agent/turn-stopping`。CLI agent 在 dispose 时会取消空闲维护，只靠 idle 会漏掉。
  - **硬约束（来自 CREMATOR 的 ISSUE-535）**：宿主只在轮次仍打开时接受对 `tool/result` 的 replace；在轮次外替换会损坏会话日志。因此：
    - `turn-stopping`（轮次关闭前被 await）是首选的执行点，要在 spike 中确认此时轮次仍算“打开”；
    - `turn/end` 和 `idle` 之后轮次已经关闭，不能在这时直接替换，只能把待办记下来，留到下一轮第一个 `agent/pre-step` 时执行；
    - 手动触发（如 UI 上的“立即压缩”）参照 CREMATOR 的 `/cremate`：用 `agent.followup` 开一个标记轮，在它的 `pre-step` 里执行，再拒绝这个 step，使模型看不到标记消息。
  - 所有改写都在 `agent.runMaintenance(cb)` 里执行，沿用宿主的压缩锁。
  - 同一个轮末边界（按 `turn/end` 的 seq）只处理一次。
  - `agent/pre-step` 加一道屏障：下一次请求前等本轮维护完成，有超时上限，超时就放行、本轮不压缩。
  - 取消：合并宿主 signal 和超时；已经开始的单条替换允许做完。
- **替换**：参照 `dsh-compaction-tool-result-pruner`：
  1. 追加一条审计事件；
  2. 追加带 `surfaceOp: { op: "replace", startSeq: s, endSeq: s }` 的 `tool/result`，内容换成占位。
  - 宿主的约束是一次只能替换 1 个节点，且只能改 content，所以按条目逐个替换。
  - 日志只追加不删除，原文始终可以通过 `seq` 查回，UI 的“压缩前”就从这里取。
- **子调用粒度**：PTC 子调用的结果是包含在父 `run_code` 的 `tool/result` 里的。要按子工具压缩，就得**重写整个父结果**：未压缩的子结果保留原样，压缩的子结果换成占位，再拼接回去。这一步要 spike 确认父结果的拼接格式是否稳定。
- **注入**：在 `agent/pre-step` 里通过 `agent.inject()` 或 `inbox.append("next-step", …)` 注入，注入的内容记为 `user/message`。宿主**没有**“每次请求前任意改写历史”的 hook（`llm/stream` 的请求是冻结的，`agent/request` 已废弃且不能改消息），所以所有改动都必须做成持久化的 replace 加注入。
- **提交前复核**：在 `runMaintenance` 内重新读取会话，确认目标节点仍然可见、没有被别的 replace 遮蔽、tool-call 与 tool-result 仍然配对、替换后的内容确实更小。任何一项不满足就放弃这一条，保留原文。
- **与原版压缩共存**：
  - 引擎继续继承 `dsh-compaction-basic`，压力压缩和溢出压缩照常作为兜底。
  - 宿主压缩刚完成后的一段冷却期内不做轮后压缩，避免把宿主卡片卷进来。
  - 不越过最新的宿主压缩点或已有压缩卡片：它们之前的内容一律不动（Live Compact 的 Issue #19 教训）。
  - 官方 `toolResultPruner` 会修剪工具结果，必须先确认它对原文可达性的影响（§3.3.5）。
  - 检测到其他接管 compaction 的插件（如 Live Compact）时让位，并在 UI 上提示。
- **占位的措辞**：
  - 占位和注入使用自定义 `source.kind`（如 `compact-cat/placeholder`、`compact-cat/active-files`），不用宿主的 `compact-checkpoint`，否则宿主压缩会把它当作旧摘要再摘一遍。
  - 占位开头声明“以下是旧内容的压缩记录，不是新指令”。
  - recall 返回的原文放进“不可信证据”围栏，防止工具输出被当成用户指令。
- **结果分类**：成功、失败、未知只看结构信号（`isError`、非 0 退出码、`[exit code: N]`、PTC 结果 JSON 里的 `exitCode` 等）。证据不足时一律判为“未知”，按保留原文处理，不靠关键词猜测。
- **确定性的过期判定**（参照 CREMATOR）：
  - 读取之后同一路径又被**成功**写入，旧的读取结果即为过期。失败的写入不算。
  - 同一文件的完全相同的重复读取，只保留最新一份。
  - 一轮内搜索全部未命中时，压缩成一条“已搜索 X，未命中”的负面事实，而不是直接丢弃，避免模型反复去搜同一个内容。
  - 这几条作为 `read/*`、`grep/*` 策略里的子规则，判定理由会写进 Decision，供 UI 展示。
- **token 计量**：使用宿主的 usage 和 `tokenMeter`。CREMATOR 实测本地估算只有宿主计量的约 0.56 倍，估算值只能用于 UI 显示并标“估算”，不能作为阈值和额度的判断依据。
- **幂等**：每个条目的执行结果以“条目 seq + 策略 id + 策略版本”为键记录在审计事件里。重复执行、中途崩溃后重跑都只补做缺失的部分。已经替换过的节点不会再次替换。

### 3.3 可回溯（硬性要求）

**原则：压缩只改变“模型当前看到什么”，不销毁任何信息。任何压缩结果都必须能沿句柄找回原文。**

#### 3.3.1 原文存在哪里

- 原文的首选来源是宿主的会话日志。日志只追加不删除，`replace` 只在模型可见视图里遮蔽原节点，原事件仍可通过 `session.eventAt(seq)` 读取。
- 默认**不另存一份原文**：不维护“一份数据两处写入”，也就不会出现两边不一致。
- 风险：Live Compact 发现官方 `toolResultPruner` 会把工具结果改成 `[... tool result middle pruned ...]`，因此他们在修剪前另存原文（shadow 备份）。这与“replace 只遮蔽、原事件仍在”的判断是否冲突，要在 spike 2.0 中用真实会话确认：
  - 如果 `eventAt(原 seq)` 仍能拿到完整原文，就维持“不另存”。
  - 如果拿不到，就在修剪前捕获原文。做法参照 Live Compact：按会话分目录，每条原文配 sha256 和字节数，写入时先写 tmp 再 rename，读取时校验，校验不过视为没有备份。句柄指向这份备份。Windows ACL、容量轮换 worker 等复杂度暂不引入。
- 例外：§4.2 的“轮开始时的文件基线”和 §4.1 的“注入时的磁盘快照”不在日志里。只要它们的内容进入了上下文，就随注入的 `user/message` 一起落进日志；没有进入上下文的基线只用于计算 diff，丢了也不影响回溯。

#### 3.3.2 压缩记录

每次执行非 `keep` 的判定，先追加一条审计事件，再追加 replace。审计事件的内容：

```ts
interface CompactionRecord {
  handle: string;          // cc:<sid>:<seq>[/<subCallId>]
  targetSeq: number;       // 被遮蔽的原始事件
  subCallId?: string;      // 子调用粒度时，指出父结果中的哪一段
  replaceSeq?: number;     // 写入的 replace 事件（追加后回填，或用顺序推导）
  policy: { id: string; version: number };
  action: Decision["action"];
  originalHash: string;    // 原文内容哈希，用来校验找回的内容是否就是当初被压缩的那份
  originalTokens: number;
  replacedTokens: number;
  turn: number;
}
```

- 审计事件不进入模型上下文。它同时是幂等键（§3.2）和 UI 的“压缩前后对照”的数据来源。
- 先写审计事件、后写 replace：中途崩溃时最多留下一条没有对应 replace 的记录，重跑时补上 replace 即可，不会出现“上下文已被压缩、却找不到记录”的状态。

#### 3.3.3 三条找回途径

| 谁找回 | 途径 | 说明 |
| --- | --- | --- |
| 人（UI） | 条目详情的“原文”tab | 按 `targetSeq` 从日志拉取，再按 `subCallId` 切出子调用那一段，并校验 `originalHash`。被压缩的条目在树上显示“已压缩 · 策略 id”，可以展开看原文 |
| 模型（会话中） | 插件注册的工具 `recall(handle, range?)` | 返回原文，按文本输出；单次和每轮都有 token 额度（§3.4.1），超出时分段或提示下一轮再取。每个占位和墓碑里都带句柄和一句提示：“需要原文时调用 recall” |
| 人（撤销） | UI 上对某个条目、某一轮或整个会话执行“恢复” | 追加一次 replace，把内容换回原文，并写一条 `action: "restore"` 的记录。不改写历史，可以反复执行 |

- `recall` 的结果本身也会进入上下文。它被标记为“回溯结果”，下一轮默认按普通工具结果参与压缩，并且得到的句柄仍指向同一个原始事件（不会形成“句柄指向句柄”的链）。
- `reinject` 的情况：注入的是最新磁盘内容，但当初 `read` 到的旧版本仍在日志里，可以通过 recall 找回，用来回答“当时看到的是什么”。
- `diff` 的情况：每个文件的记录对应多个原始 `edit`/`write` 事件，所以记录携带**多个句柄**，每个都能单独找回原始参数和结果。
- 宿主原版的压力压缩（`compaction/summary` + 区间 replace）也只是遮蔽，原文同样在日志里。UI 要把它显示成“宿主压缩点”，并能查看区间内的原文。宿主摘要里没有本插件的句柄，模型无法用 recall 精确找回其中的条目，这是已知的限制。

#### 3.3.4 必须保证的不变量（用测试固定）

1. 对每个非 `keep` 判定，`recall(handle)` 返回的内容的哈希等于 `originalHash`。
2. 任何时候，模型可见上下文中每个被替换的节点都能找到对应的压缩记录。
3. “压缩 → 恢复”之后，该节点的模型可见内容与压缩前完全一致。
4. 同一轮重复执行压缩，不会产生新的记录和新的 replace。

#### 3.3.5 需要 spike 确认

- 插件能否向 agent 注册自定义工具（`recall`），注册在哪个服务上，以及在 PTC（`run_code`）里是否可以调用。**未验证。**
- 官方 `toolResultPruner` 修剪工具结果后，`eventAt(原 seq)` 拿到的是完整原文，还是修剪后的文本（Live Compact 的经验是后者）。结论决定是否需要原文备份（§3.3.1）。**未验证，优先级最高。**
- `agent/turn-stopping` 执行时，轮次是否仍算“打开”，即能否在这里安全地 replace `tool/result`（CREMATOR ISSUE-535）。**未验证，优先级最高。**
- 宿主是否会清理或截断会话日志（例如删除会话、导出、日志轮转）。如果会，原文会随之丢失，需要在文档和 UI 上说明“回溯范围以会话日志存在为前提”。**未验证。**
- 子 agent 的会话是独立日志，句柄里要带会话 id，`recall` 需要能跨会话读取。**未验证。**

### 3.4 配置

#### 3.4.1 预算类配置项

这些配置和插件现有的 `takeoverPresets`、`inspectorEnabled` 一起放在 `src/config` 的 schema 中，宿主设置页会自动生成表单，二期 UI 调参也读写这几项。所有项都是 `volatile`：修改后从**下一轮**开始生效，不回溯已经执行过的压缩。

| 配置键 | 含义 | 默认值 | 取值范围 | 0 的含义 |
| --- | --- | --- | --- | --- |
| `activeFiles.windowTurns` | 活跃文件窗口 N：最近 N 轮内读过或改过的文件算活跃 | `1` | 0–10 的整数 | 不重新注入，所有读取都只留占位 |
| `activeFiles.maxTokensPerFile` | 单个文件每次注入的 token 上限 | `8000` | 0–100000 | 不注入任何文件内容 |
| `activeFiles.maxTokensTotal` | 每轮“活跃文件”注入的总 token 上限 | `24000` | 0–200000 | 不注入任何文件内容 |
| `activeFiles.maxWindowRatio` | 注入总量占模型上下文窗口的比例上限 | `0.05` | 0–0.5 | 不注入任何文件内容 |
| `recall.maxTokensPerTurn` | 模型每轮通过 `recall` 取回原文的 token 总上限 | `16000` | 0–200000 | 关闭模型侧 recall（UI 查看原文不受影响） |
| `recall.maxTokensPerCall` | 单次 `recall` 返回的 token 上限，超出时分段 | `8000` | 1000–100000 | — |
| `recall.maxWindowRatio` | 每轮 recall 总量占上下文窗口的比例上限 | `0.03` | 0–0.5 | 关闭模型侧 recall |

**生效值 = min(绝对上限, 比例上限 × 当前模型上下文窗口)**。同时设绝对值和比例，是因为窗口大小差别很大（样本会话是 1M，常见模型是 128k）：

| 窗口 | 注入总量生效值 | recall 每轮生效值 |
| --- | --- | --- |
| 128k | min(24000, 6400) = **6400** | min(16000, 3840) = **3840** |
| 200k | min(24000, 10000) = **10000** | min(16000, 6000) = **6000** |
| 1M | min(24000, 50000) = **24000** | min(16000, 30000) = **16000** |

**默认值的理由**

- `windowTurns = 1`：目标是注意力集中，只保证“上一轮还在用的文件”可以直接看到。更早的文件留占位，模型需要时重新 read 的成本很低。
- `maxTokensPerFile = 8000`：大约 600–900 行代码，能放下大多数单个源文件；超出时按 §4.1 的规则降级为“改动附近的窗口”或“只留占位”。
- `maxTokensTotal = 24000` 与 `maxWindowRatio = 0.05`：大约能放 3 个满额文件；窗口小的模型由比例收紧，避免注入挤占工作空间。
- `recall` 比注入更紧（16000 / 0.03）：recall 是模型主动行为，最容易出现“把压缩过的内容整批召回”而抵消压缩效果。每轮约 2 次满额调用，足够核对细节。

**超限时的行为**

| 场景 | 行为 |
| --- | --- |
| 单个文件超过 `maxTokensPerFile` | 被改过的文件只注入改动附近的窗口，其余文件只留占位；在注入中写明“已截断，完整内容请 read” |
| 本轮注入总量超限 | 按“最近被改 > 最近被读 > 更早”排序依次放入，放不下的只留占位，并在注入开头列出被跳过的文件 |
| 单次 recall 超过 `maxTokensPerCall` | 返回第一段，并附带下一段的 `range` 提示 |
| 本轮 recall 总量用尽 | 不返回内容，只返回“本轮回溯额度已用完（已用 X / 上限 Y），下一轮重置，或换用 read 等工具”，同时附上句柄。原文依然完整保留，所以**额度只限制“本轮能取回多少”，不影响可回溯性** |

- token 计数优先使用宿主的 `tokenMeter`，没有时按字符估算。估算时偏保守（按较多的 token 算），宁可少注入也不超限。
- 预算计数按轮重置，存在插件的运行时状态里。计数丢失（例如进程重启）时从 0 开始，最坏情况是本轮多给一些额度，不影响正确性。

#### 3.4.2 策略配置

- 策略的选择和参数存放在插件配置里（schemastery），结构是 `{ [tool]: { policy: string; params: object } }`，以便宿主设置页也能编辑。
- UI 上的调整通过宿主的配置写入能力保存；能否从客户端写插件配置，以及是否需要 Remote，在二期 spike 中确认。
- 策略代码随插件发布，UI 只能选择和调参，不能编写新策略。

### 3.5 二期任务拆分

| # | 任务 |
| --- | --- |
| 2.0 | Spike：在 turn-stopping 或 idle 时执行 replace 的时机与锁；父 `run_code` 结果的拼接格式；客户端写配置的方式；§3.3.5 的回溯前提 |
| 2.1a | 可回溯底座（先于任何压缩策略）：压缩记录、句柄、`recall` 工具（含额度）、恢复操作，以及 §3.3.4 的不变量测试 |
| 2.1b | §3.4.1 的预算配置项：schema、默认值、生效值计算（纯函数，按窗口大小测试边界和 0 值） |
| 2.1 | 首批策略（纯函数 + 测试）：`read/reinject`、`edit/diff`、`grep/placeholder`、`error/keep`、`noop/keep` |
| 2.2 | 执行器：判定 → 压缩记录 → replace / 注入，保证幂等；没有句柄的判定拒绝执行 |
| 2.3 | 活跃文件注入（§4.1） |
| 2.4 | UI：策略标签、压缩前后对照、恢复按钮、工具的策略列表、矩阵总览 |
| 2.5 | UI 调参：预演 → 确认 → 保存 |
| 2.6 | 用真实任务做 A/B：开启和关闭各跑同一组任务，比较完成率和上下文峰值。参照 Live Compact 的回忆测评：先埋入约束和细节，再灌入大量工具输出，最后不许读文件、凭上下文答题，统计答对比例 |
| 2.7 | 回归测试按问题编号建立：每个踩过的坑一个可复现的测试（参照 Live Compact 的 `test:gate`） |

## 4. 讨论

### 4.1 文件读取：压缩为占位，每轮再注入，是否可行？

**结论：可行，并且已确定只注入“活跃文件”的最新内容。** 具体设计如下。

**做法**

1. 每轮结束时，对本轮每个 `read` 结果执行 replace，换成占位：
   `[compact-cat] 已读 src/a.ts L1-200（读取于第 3 轮，句柄 cc:9f3a:1234/s2）。若为活跃文件，最新内容见本轮的“活跃文件”注入；否则需要时重新 read。若要看当时读到的版本，调用 recall。`
2. 下一轮第一个 step 前，注入一条 `user/message`（自定义 `source.kind`，例如 `compact-cat/active-files`），内容是活跃文件的**当前磁盘内容**。原来读的是哪些行段就注入哪些行段，并附上行号。
3. 活跃文件的判定：最近 N 轮被读过或改过的文件，N 和注入上限见 §3.4.1 的配置。不活跃的文件只留占位，模型需要时自己重新 `read`。

**好处**

- 上下文里不会出现同一文件的多个过期版本。改过的文件，模型看到的永远是最新内容，`edit` 的 oldString 更不容易失配。
- 重复读同一个文件的成本不再累积。

**风险与对策**

| 风险 | 对策 |
| --- | --- |
| 注入本身也是历史，每轮都注入会越积越多 | 每轮结束时把上一轮的“活跃文件”注入也 replace 成一行占位，保证任意时刻最多只有一份 |
| 文件被改动后行号漂移，按行段注入会错位 | 被改过的文件注入全文；超过 `activeFiles.maxTokensPerFile` 时只注入改动附近的窗口，并在占位里说明 |
| 大文件撑爆上下文 | 每个文件和整次注入都有 token 上限（§3.4.1），超出时降级为“只留占位” |
| 文件已删除、在工作区外、是二进制 | 注入一行状态说明，不注入内容 |
| 模型早先的推理引用了旧内容 | 这是可以接受的取舍：最新内容比过期快照更可信。在占位里写明“内容可能已变化” |
| `read` 发生在子 agent 或 bash `cat` 中 | 一期和二期只处理宿主的 `read` 工具；`bash` 输出走单独的策略，不做文件识别 |
| 宿主 `agent/pre-step` 只能替换本 step 新进入的 inbox 消息 | 注入走追加，不依赖改写历史，所以不受影响 |

**需要 spike 确认**：`read` 子调用的参数和结果格式（路径、offset/limit、行号前缀）能否被稳定解析。

### 4.2 文件修改：每轮压缩后只留“修改了 xxx 文件”记录和对应 git diff，是否可行？

**结论：可行。建议 diff 以工具参数为主、git 为辅，而不是单纯依赖 `git diff`。**

**做法**

本轮所有成功的 `edit`/`write` 结果和参数，压缩成每个文件一条记录：

```
[compact-cat] 第 3 轮修改了 src/a.ts（2 处 edit，原始调用 cc:9f3a:1301/s1、cc:9f3a:1301/s2），本轮净 diff：
@@ -10,3 +10,4 @@ ...
```

失败的 edit 保留原始诊断（对应策略 `error/keep`），因为后续的修正往往依赖它。

**为什么不直接用 `git diff`**

| 问题 | 说明 |
| --- | --- |
| 混入别人的改动 | `git diff` 是相对 HEAD 的累计差异，会混入用户之前未提交的改动和其他轮次的改动，不是“本轮做了什么” |
| 非 git 工作区 | 会直接失效 |
| 修改来源多样 | 文件可能被 `bash`、格式化工具、子 agent 修改 |

**建议的 diff 来源**

1. 首选：从 edit 参数（oldString/newString）和 write 内容直接生成，确定且无需 IO。同一文件多次 edit 合并成本轮的净 diff。
2. 补充：轮开始时为本轮将要改动的文件记录基线（第一次 edit 前读取原文），轮结束时与磁盘对比，就能捕获 bash 或格式化带来的额外变化。基线只存在插件状态里，不进上下文。
3. git 只用于“文件历史”这类展示，不作为压缩依据。

**风险与对策**

| 风险 | 对策 |
| --- | --- |
| diff 过大 | 超过上限时只保留文件列表、增删行数和 hunk 头，模型需要时自己读文件 |
| 与 §4.1 重复 | 若同一文件同时是活跃文件，记录里只保留统计和 hunk 头，内容以活跃文件注入为准 |
| 回滚和“为什么这样改”的信息丢失 | 意图一般在助手输出里，助手消息不在压缩范围内，予以保留；原始 edit 参数可以通过句柄 recall 找回 |

## 5. 待确认问题

1. 方案 A（host 投影 + Remote）能否落地？第三方插件能否生成 Typert 产物？——一期 spike 1.0。
2. 右侧栏宽度下“放大详情”弹层的形态：使用宿主 dialog 组件，还是插件自绘？
3. 二期压缩是否需要每会话开关？（撤销已经作为可回溯的一部分纳入 §3.3.3。）
4. 判定 `drop` 和 `summarize` 是否要在二期提供，还是只保留接口（`summarize` 的一种实现方式见 §6.1 的模型兜底）。两者都已受可回溯约束：`drop` 留墓碑和句柄，`summarize` 的摘要附上被摘要条目的句柄列表。
5. 本轮结束就压缩本轮，还是像 Live Compact 那样保留最近 N 个工具轮不动（它默认 3 轮）？前者注意力最集中，但刚读的内容下一轮就变成占位，要靠活跃文件注入兜底。建议加一个配置 `keepRecentTurns`，默认 0（即本轮就压），由 A/B 测评决定是否调整。

## 6. 后续（不在本期）

- 前缀缓存友好：把 replace 攒到压力阈值附近再批量执行，或者只替换较早的轮次。
- 递归展开子 agent 会话。
- 基于 LLM 的摘要策略（并入 §6.1）。

### 6.1 可选兜底：模型裁决未覆盖的候选（借鉴 CREMATOR）

**思路**：固定规则先处理“能证明已经没用”的内容，剩下没有策略能确定处理方式的候选（判定为 `defer` 的条目）列成一张表，交给模型在**会话分叉**上逐条决定：保留、丢弃，还是生成摘要。主会话的上下文不受这次裁决对话的影响。

**定位**：可选的兜底，默认关闭，不是主路径。主路径仍是确定性的工具策略，原因是成本可控、结果可复现、UI 上能解释。

**流程**

1. 每轮结束时，确定性策略照常执行。
2. 收集本轮和之前累积的 `defer` 候选，达到触发条件后进入裁决。触发条件做成配置，可以是候选的 token 总量超过阈值，也可以是上下文用量越过某条线。参照 CREMATOR，用量要先回落、再越过线才会再次触发，避免反复裁决。
3. 在会话分叉上给模型一张候选表。每行包含：句柄、工具、路径或签名、token 数、几行锚点摘录。**不附全文**，模型需要看全文时可以调用 `recall`（受额度限制）。
4. 模型对每个句柄返回一个裁决：
   - `keep`：保留原文；
   - `drop`：留墓碑；
   - `summarize`：附上它写的摘要，用摘要替换原文；
   - 可选 `keeplines`：只保留指定行段。
5. 执行器校验输出，再按 §3.2 和 §3.3 的流程执行：先写压缩记录，再 replace；摘要和墓碑都带句柄，保持可回溯。

**约束**

- 输出格式严格校验（JSON lines，每行一个句柄）。格式不合法、句柄不存在、漏掉的条目，一律按 `keep` 处理。
- 失败的工具结果、最后一条用户消息之后的内容、已有的压缩点，都不进候选表。
- 摘要必须比原文小，否则按 `keep` 处理。
- 摘要也被视为“旧内容记录”，加上前言和围栏，防止被当成指令。
- 裁决结果按“句柄 + 原文哈希”记录。同一条目不会被反复问，除非原文变了或者用户在 UI 上要求重新裁决。
- 裁决用的模型和 token 预算单独配置。超出预算时，剩下的候选保持 `defer`。

**UI**

- 条目上显示“模型裁决：保留 / 丢弃 / 摘要”，可以查看模型给出的理由和摘要原文。
- 可以单条撤销，走 §3.3.3 的恢复。
- 统计“`defer` 候选的数量与 token”，提示哪些工具值得补一条确定性策略。这正好把模型兜底变成发现新策略的来源。

**需要 spike 确认**

- 会话分叉的方式：宿主是否提供 fork 或子 agent 能力，以及分叉的成本和隔离性。CREMATOR 在 DSH 上做过，实现时参照它的 DSH 适配器。
- 兜底裁决是放在轮末执行，还是放到下一轮第一个 `pre-step` 前执行：它要额外请求一次模型，可能会拖慢轮次收尾。

## 7. 参考：Live Compact（`dsh-live-compact` 1.1.12）

本节记录同类插件可借鉴的做法与踩过的坑，供实现时对照。来源是它的源码、CHANGELOG 和 `docs/next-version-plan.md`。

**它是什么**：每轮结束时在本机把较早的长工具输出切成一张“卡片”（`spine-checkpoint`），整段区间 replace 掉，不调用模型。保留最近 3 个工具轮不动。原文另存为本机备份。设置页通过 `plugins.row.config` 注册，没有侧栏 UI，也没有给模型的回溯工具。

**直接采纳**

| 做法 | 本计划中的位置 |
| --- | --- |
| `turn-stopping` 加 `turn/end` 双触发，`idle` 兜底，改写放进 `runMaintenance`，`pre-step` 设屏障 | §3.2 触发 |
| 写入顺序 `compaction/start` → `compaction/summary` → 带 `surfaceOp: replace` 的消息（`sourceEventSeqs` 填被替换的 seq）→ `compaction/end` → `sessions.flush`。宿主和其他工具能识别这是一次压缩 | §3.2 替换、§3.3.2 压缩记录（压缩记录可以直接放进 `compaction/summary`，不必另造事件类型） |
| 自定义 `source.kind`，不用 `compact-checkpoint` | §3.2 占位的措辞 |
| 已有卡片或压缩点作为“地板”，不越过 | §3.2 与原版压缩共存 |
| 提交前复核区间、用户边界、工具配对；替换后必须更小 | §3.2 提交前复核 |
| 失败、成功、未知只看结构信号，未知按保留原文处理 | §3.2 结果分类 |
| 宿主压缩后的冷却期 | §3.2 与原版压缩共存 |
| 旧内容前言与“不可信证据”围栏 | §3.2 占位的措辞 |
| 回忆测评与按 issue 编号的回归测试 | §3.5 任务 2.6、2.7 |
| 配置字段全部 `.volatile()`，不在 schema 里写默认值（否则宿主不显示表单）；优先级为配置 > 环境变量 > 默认值 | §3.4，实现时遵守；本插件暂不提供环境变量 |

**有条件采纳**

- 原文备份（shadow）：只有在 spike 证明 pruner 会让日志原文不可达时才引入，并且只实现最小子集（§3.3.1）。
- 持久 cursor（先写 tmp 再 rename，遇到失败不越过）：只在需要异步捕获原文时才引入。

**它踩过的坑，我们要预先避免**

1. 切点越过已有卡片，前缀缓存失效，下一轮输入回到 21–24 万 token（Issue #19）。即使不考虑费用，越过卡片也会把已压缩的内容再压一次，导致信息越压越少。
2. 每个工具结果都同步拷贝整份日志、同步写盘，造成卡顿。一个空闲回合只读一次会话，token 只在开始和每次真正替换后测量。
3. pruner 先改了原文，备份拿到的是修剪后的内容。拿到的文本带修剪标记时不能当作原文。
4. 同一会话里 `toolCallId` 可能重复。句柄不能只用 callId，要用 seq（本计划已如此）。
5. 写了原文、还没写 meta 时崩溃。写入顺序要保证中途崩溃后状态可以识别并补齐（§3.3.2 的“先记录后替换”）。
6. 工具输出被模型当成用户指令。所有回放原文的地方都要加围栏。
7. 宿主摘要返回空时一直空转。任何“压缩失败”都要直接保留原文，并有重试上限。
8. 与其他压缩插件同时运行时互相改写。检测到后要让位。

**可以避免的复杂度**

- Windows ACL、PowerShell、容量轮换 worker、跨进程根目录锁：这些占了它大部分代码，都是“另存原文”带来的。我们优先依赖会话日志。
- 本地和云端双引擎，以及按 provider 地址推断走哪套：我们只以注意力为目标，不区分。
- 模型摘要（Thunder）与官方摘要的混合路径。

**它缺少、需要我们从头设计的**

- 给模型的 `recall` 工具。它的规划（`docs/next-version-plan.md`）里的约束可以采纳：绑定当前会话、限制条数和字节、结果不自动注入（与 §3.3.3、§3.4.1 一致）。
- 上下文树的侧栏 UI（一期）。

## 8. 参考：Agent-Memory-CREMATOR

来源：<https://github.com/zman406986/Agent-Memory-CREMATOR>（本地浅克隆在 `.ref/Agent-Memory-CREMATOR`）。

**它是什么**：
- 结构：宿主无关的核心库 `@cremator/core`，加上 DSH 适配器 `cremator-dsh` 和 OpenCode 适配器。
- 做法：以单个工具结果为粒度，用“证明已经是死内容才删”的确定性规则做清理，剩下的候选列成表，交给模型在会话分叉上裁决。
- 回溯：原文存在按会话划分的 SQLite 账本和 blob 中。模型通过 `necromancy(id)` 工具按 sha256 校验后逐字节找回。
- 局限：README 自述“未证明对回答质量有影响”。

**直接采纳**

| 做法 | 本计划中的位置 |
| --- | --- |
| tool-result 的 replace 只能在打开的轮次内执行（ISSUE-535）；手动压缩用 `agent.followup` 开标记轮，再拒绝这个 step | §3.2 触发 |
| 替换写法：`session.append(type, data, { surfaceOp: { op: "replace", startSeq, endSeq }, sourceEventSeqs })` | §3.2 替换 |
| 墓碑统一一行：`[not retained] <路径> <行范围> — about: <短标签> · recall:<句柄>` | §3.3、§4.1 的占位格式参照这一形式 |
| 句柄解析宽松，接受几种等价写法；找回前先校验 sha256 | §3.3.3 recall |
| 过期读取、相同重读、搜索未命中压成负面事实 | §3.2 确定性的过期判定 |
| 失败结果一律不删 | 与 `error/keep` 一致 |
| token 读数使用宿主 usage，不自己估算 | §3.2 token 计量 |
| 通过 webServer 注册路由给客户端供数 | 一期方案 B 之外的备选取数通道（注意路由需要自行鉴权） |

**需要留意的坑**
- 追加空的 `system/message` 时要带 `sections: []`，否则会清掉宿主的段落折叠和前缀缓存（ISSUE-609）。我们如果追加 system 类消息也要遵守。
- 宿主不暴露缓存水位线，涉及缓存的端到端测试很难做。我们不以缓存为目标，影响不大。
- 工具返回值必须是无损 JSON。`recall` 的返回值要遵守这一点。

**不适用 / 应避免**
- 为保护前缀缓存而设计的“revert + 追加”、guard、计划摘要、意图收据：复杂度极高，我们不以缓存为目标，直接替换即可。
- 让模型逐条裁决的“问表”作为**主路径**：成本高、可能被拒答、需要多轮。我们的主路径是确定性的工具策略；“问表”记为可选的兜底，只处理没有策略覆盖的 `defer` 候选，并且可以生成摘要（§6.1）。
- 回溯没有额度、存储永不过期：我们有每轮额度（§3.4.1）。如果引入原文备份，也要有清理策略。
- 工具分类写死在 switch 里：我们使用可注册的工具/子工具策略表，并把命中的策略 id 记到条目上供 UI 展示（§2.4）。
- 它的 UI 只有一个“已火化字节数”计数，没有上下文树，没有活跃文件注入，也没有 edit diff。这三项是我们与它的主要差异。

