# 实施记录

只记录长期有效的结论：架构决策与理由、踩过的坑、门禁结果。逐日流水与已过时的过程记录不写在这里。

## 架构

- 骨架阶段不做任何自定义压缩：引擎直接继承宿主 `@deepseek-ai/dsh-compaction-basic`，压缩行为与宿主原版一致；引擎缺失或构造失败时回退原版压缩。
- 上游依赖只允许出现在 `src/host/adapter.ts`（`STOCK_ENGINE`、`loadCompactionBasic`、`loadSchema`）；`src/host/entry.ts` 只做配置解析与装配，其余模块不得直接 import `@deepseek-ai/*`。
- 插件自有配置键（`takeoverPresets`、`inspectorEnabled`）集中在 `src/config`，进入引擎前由 `hostConfig` 剥离，宿主引擎不会看到未知键。
- 客户端只注册一个占位侧栏 tab；宿主在运行时通过 `__ModuleLoader__` 提供 React 18.3.1 与 `dsh-client-ui-primitives`，插件产物不得内联第二份 React。
- `package.json` 脚本必须写 `vp <cmd>`，不能写 `vpr <cmd>`：`vpr` 等价于 `vp run`（`node_modules/vite-plus/dist/bin.js:1887` 按 argv0 补 `run`），而 `vp run <name>` 执行的就是 `package.json` 里的同名脚本，脚本内再写 `vpr <name>` 构成自我引用；task runner 检测到后直接跳过并以 0 退出，导致 `pnpm test` / `pnpm lint` 假绿。`vp <cmd>` 触发的那条 "you are running as a built-in command" 提示无害，可以忽略。
- 不设单文件行数上限：原先的 400 行守卫（`scripts/size-check.ts` + `pnpm check:size`）已移除。理由是横向树形视图这类组件天然需要较多渲染分支，用行数硬切只会逼出无意义的拆文件；模块边界按职责划分，不按体积划分。
- 2026-11-25 曾清空全部旧实现（含 21 条提交）并从单一根提交重建历史；旧实现已不存在，无需在本文档中保留其细节。

- 一期取数走 host 投影 + 只读 HTTP 路由（`/api/compact-cat/*`），客户端轮询；不依赖 Typert 产物与会话投影能力，headless 环境没有 `webServer` 时路由安静地不注册，其余功能不受影响。
- 路由挂在 `webServer.register` 上，而不是 `connection.fetch`：后者在 `dsh-web-app` 的 `/api` 通道下，未认证的浏览器请求会被 401 拦下；`webServer` 路由自带 Host/Origin 围栏（同源校验 + 只允许 GET/HEAD），读取只涉及当前进程内的会话快照。
- 投影是纯函数（`src/trajectory/project.ts`），宿主事件形状变化只影响 `src/trajectory/events.ts` 的解析层；工具调用事件必须自己进 surface 集合——`tool/call`、`tool/ptc-dispatch` 不是消息事件，漏掉会把整棵树压扁成“助手输出 + 工具结果”。
- 宿主 `surfaceOp` 同时存在裸字符串（`"append" | "replace"`）与对象（`{ op, startSeq, endSeq }`）两种写法，判断遮蔽必须两种都认。
- 压缩的遮蔽区间在计量事件上（`compaction/summary|prune` 的 `data.shadowedRange`），不在 replace 的 `surfaceOp` 里；摘要事件本身就是模型可见的一条消息，必须作为 surface 节点挂进树，否则“压缩点”在树上是空的。紧随计量事件的那条 replace 只算一次压缩，其余 replace 各算一次。
- 热重载会复用同一个运行上下文。入口若在构造函数里就 `new` 压缩引擎，而激活随后在某一步抛错（或在构造函数内抛错），已注册的 `compaction` 就会留在作用域里；下一次加载构造时直接报 `service "compaction" has been registered at <CompactCatEntry>`，插件永久起不来。因此：构造函数只保存参数，路由与引擎都在 `install()` 里创建；进激活前用 `src/engine/lifecycle.ts` 看服务归谁——无服务就建，属于本条目自己或已卸载 fiber 的残留先卸再建，由其他活动插件提供的则让位（不注册、不报错，轨迹仍可用）。已用 Cordis 4.1.0 + 原版引擎在本地复现并验证修复。
- 右侧栏入口：`sidebarRightTabs.register` 只声明 tab 类型，导航页里那张入口卡片来自定义里的 `guide` 列表；缺 `guide` 时右侧栏不会出现任何入口（本 profile 的右侧栏由 dsh-better-sidebar 接管，它逐个把宿主 tab 类型的 guide 转成自己的卡片）。另外 `title` 是函数 `title(address)`，不是字符串。装了 dsh-better-sidebar 的 profile 再通过可选的 `ctx.betterSidebar.registerTab` 注册一个自己的 tab；宿主没有右侧栏时回退到 frame 级 `shell.overlay` 的悬浮按钮。
- 入口不依赖侧栏实现：右侧栏入口卡片来自导航页（guide），而导航页本身可能被别的插件接管或隐藏，插件无法可靠探测“侧栏里到底有没有入口”。所以除了登记 guide 与 dsh-better-sidebar 的 tab，始终在 frame 级 `shell.overlay` 挂一个悬浮入口（跟随当前会话，靠 `uiSession.adapter.current` 快照）。
- 悬浮入口要用 webServer 的只读路由，浏览器必须先有认证 cookie：入口地址带的 `token` 通过 `/connect?token=…&interactions=none` 换一次同源 cookie，失败只影响取数。
- 入口按 dsh-context 的做法补齐（它在同一台机器上显示正常，是最好的对照）：注册表是服务，`ctx.inject(['sidebarRightTabs'], …)` 等它就绪再 `tabs.register`，而不是在 apply 里直接读 `ctx.sidebarRightTabs`；再注册 `main`（keyed）+ `sidebar.panellist`（list，同 id）给主栏和左侧栏面板列表各一个入口。guide 卡片的 key 是 `providerId::entryId`，与 profile 里 `guideOrder` 写的 `compact-cat::compact-cat` 一致。
- 读取失败不再显示成“空会话”：面板保存失败原因（如 `trajectory 401`），并提示可能是浏览器缺少宿主登录 cookie（`/api/compact-cat/*` 在连接服务层按浏览器会话鉴权）。
- 与 dsh-better-sidebar 的入口只能选一个持有者：它会把 providerId 形如 `dsh-better-sidebar:<x>`、entryId 同为 `<x>` 的 guide 卡片当成自己的 descriptor，再用 kind `<x>` 注册一次原生 tab；若插件自己也注册了同 kind，宿主报 `tab kind "x" is already registered (extension)`。因此检测到 better-sidebar 时只走它的 `registerTab`，不注册宿主 tab 类型；没有它时才走宿主两阶段注册。
- 按用户要求只保留右侧栏入口：不注册左侧栏面板列表（`sidebar.panellist` / `main`）与悬浮按钮，避免多出无谓的入口。
- 只读路由的鉴权要交给宿主的 connection 服务，但必须把**原始 Node 请求**传进去：`requestRejection` 读的是 `req.headers`（普通对象），传 Fetch 的 `Request`（`Headers`）会让它读不到 Host，于是按“不信任”拒成 401。鉴权失败要用它返回的状态码，不能再统一当成 403。
- 现场诊断：`/api` 前缀被连接服务独占，未认证的 `/api/**` 先得到 401，插件自己的路由根本没被调用；认证通过后才由宿主的 `/api` 通道分发，未注册的路径才回 404。所以“trajectory 404”是已认证、但 `/api/compact-cat/*` 没有注册成功，而不是登录问题。
- 客户端包在宿主的「按需工厂」里执行时，`React` 绑定还没初始化：模块顶层出现 `class X extends React.Component` 会在继承表达式那一刻抛 `Class extends value undefined`，整个客户端包不注册、面板一片空白且没有报错。类继承必须包进函数，首次渲染再求值。
- 可选服务一律用 `ctx.get(name)` 读，不要用 `ctx.connection` / `ctx.webServer` 访问器：未在插件 `inject` 里声明的服务会抛 “cannot get property … without inject”，被 catch 吞掉后表现为路由静默缺失。
- 浏览器请求 `/api/**` 由宿主连接服务独占分发：路由要注册到 `ctx.connection.fetch`（精确 Fetch 路由，鉴权由连接服务完成），只注册在 `webServer` 上会被 `/api` 前缀抢先接手而 404。
- 加载器把本条目当**对象插件**交给 cordis：只读 `apply`，类上的 `install()` 生命周期不会被调度（`isConstructor` 契约只适用于函数/类形态）。入口必须有静态 `apply`，在里面建实例并 `install()`。判断依据是 cordis `Registry.resolve` + `Fiber._runner.execute` 读的是 `runtime.callback`，而加载器给的是 `unwrapExports(module)` 后的类对象。
- cordis 的 `ctx.inject(services, cb)` 回调里**不能再注册 effect**（报 “Invalid effect”），也不能在回调里再 `inject`；要做的事在回调里直接做，清理靠返回值。
- `compaction` / `webServer` / `connection` 都不能用访问器读：凡不在 `static inject` 里的服务，`ctx.xxx` 访问器会抛 “cannot get property … without inject”，一律用 `ctx.get()`。需要等就绪的服务在 `inject` 里一次列齐。
- 侧栏入口不要按“对方是否已存在”择一注册：better-sidebar 常比本插件晚出现，先到的一方看到“没有对方”就只注册一条，导航页反而整条消失。两条路径都注册是对的，但**必须用不同的 kind**：better-sidebar 会给每一个 descriptor 用 `kind: descriptor.id` 再注册一个原生 tab 类型，若与宿主侧的 kind 相同，第二个 `extension` 会被宿主注册表拒绝（`tab kind "…" is already registered (extension)`）。因此宿主侧用 `dsh-compact-cat::pane`、better 侧用 `dsh-compact-cat::better`，实现 id 才保持唯一。
- 宿主按自己的 schema 校验整份插件配置：出现一个它不认识的键，**整行插件被判无效并静默禁用**（`enabled:false`、`fiberPhase:null`），宿主侧不激活、客户端半边不加载、侧栏入口整个消失，界面上只显示“未启用”，日志里没有错误。所以 `hostConfig` 必须按 `HOST_KEYS` 白名单收敛（清单与 `dsh-compaction-basic` 的 `Config` 对齐，由 `tests/config/host-keys.test.ts` 在真实依赖上守）。写错的键要在边界丢掉，绝不能透传给宿主。
- 定位“侧栏不显示”先分清是哪一层：①行被禁用（`listPlugins` 里 `enabled:false`）→ 配置键问题；②行 active 但 `window.__DSH_BOOT__.entries` 没有该包 → 客户端扫描问题；③两者都在仍无入口 → 注册路径 kind 冲突。用 `pluginManager/listPlugins` 的 `enabled`/`fiberPhase` 与 `__DSH_BOOT__.entries` 对读，比看界面可靠。
- 宿主只为 `static inject` 里声明过的服务挂访问器，`tokenMeter` 不在清单里：用 `ctx.tokenMeter` 会抛 `cannot get property "tokenMeter" without inject`，整条轨迹投影变 500。一律走 `optionalService` / `ctx.get`。**客户端同理**：`ctx.sidebarRight` 也会抛，且异常发生在 slot 渲染里，宿主只记一条 `slot entry crashed in 'sidebar.right.pane.tab'`，界面上表现为“tab 打开了但正文一片空白”。
- 侧栏 tab 的会话 id 必须从 slot 直接注入的 `props.sessionId`（会话作用域 standard props）取。`useTabInfo()` 返回的是 tab **记录**，而宿主把两者分开存放（`store.bySession[sessionId].layout.tabs[tabId]`），记录里没有 `sessionId`；只读 `tab.sessionId` / `sideSessionId` 永远是 undefined，面板静默走空态、一次取数请求都不发。排查时“面板有没有发 `/api/compact-cat/trajectory`”比看界面更有判别力。
- 两条入口路径必须渲染同一个外壳 `TrajectoryPanel`（含 `.cc-panel-host`）：`.cc-root` 用 `height:100%` + `flex:1` 撑开列表，高度全靠父链，少这一层宿主 pane 的高度传不下来。
- 读会话抛错时除了回 500，必须把原因写进诊断通道（`guarded` + `traceSink`）。只回 `{error:"internal"}` 会让现场只剩一个 500，根因（例如上面那条 inject 错误）永远看不到。
- 审阅补丁：路由围栏要求回环 Host（防 DNS rebinding）、拒绝 `sec-fetch-site: cross-site`、同源 Origin，并保证读会话抛错时回 500 而不是挂起；错误边界类要显式在构造函数里赋 `state`，不依赖类字段初始化（插件按不同构建目标打包时它会丢）。
- UI 证据不依赖宿主 GUI 的登录态：用 `lib/client.js` 的真实产物在本地页面里按 `__ModuleLoader__` 约定加载，取数走同一份 host 路由代码（`.tmp/plugin-harness.cjs`、`.tmp/serve-route.ts`，均不入库）。宿主注入的 `useTabInfo` 在浏览器里可以没有，组件必须能退回 `sideSessionId` 直接注入。
- 侧栏 tab 类型必须用 `sidebarRightTabs.register` 与 `sidebar.right.pane.tab` 两步注册，第二步的键是第一步的 `id`；会话 id 从 slot 注入的 `useTabInfo()`（或直接注入的 `sideSessionId`）取，不在组件里额外依赖宿主服务。
- 面板外壳最终形态（第二轮截图定稿）：标题栏整行删除（标题、模型 / 窗口文本、“全部历史 / 当前窗口”切换、展开 / 折叠两个图标一并去掉）；统计卡片下方、列表正上方只剩**一个**折叠按钮，同一个按钮按 `allCollapsed` 在两态间切换（`aria-pressed` + 图标翻转 + label 互换），折叠后再点同一个按钮即展开。紧凑 / 舒适开关移除，`data-density` 固定为 `compact`。底部“查看详情”按钮与整条底栏已删，弹层仍留在 DOM 里但不再有入口。
- 折叠按钮不再单独占一行浮在深色背景上：它成为列表卡片自己的顶栏（`.cc-cardbar`，层 2 底、细下边线、与轮次行同宽，图标靠左、17px），卡片外的深色留白整块消失，视觉上和轮次卡片是一体。按钮本身去掉描边与白底，只用次级文字色，悬停才浮出层 1 的白底。
- 折叠 / 展开图标改成一对镜像的“箭头向轨道收拢 / 舒展”符号（上行 + 下行箭头），并按状态改行距：展开时两张“行”张开，折叠时挤紧——13px 下靠单一色块分不清两个镜像方向，行距差才是真正可读的区分。图标用 `display:grid` + `row-gap`，因为 32 网格里的顶点会整个落在 viewBox 外（`viewBox` 盖住描边外扩部分，被裁掉）。
- 顶栏用 `height:24px` 而非 `min-height`：`.cc-list` 是可滚动的定高 flex 项，裸的子项会被压扁，固定高度让顶栏一直完整露出。
- 样式单独放在 `src/client/styles.css`，组件里写 `import styles from "./styles.css?inline"`，再放进 `<style>{styles}</style>`。**`vp pack`（rolldown）不认 `?raw`**（报 `UNLOADABLE_DEPENDENCY`），`?inline` 才被解析；它在产物里就是把 CSS 原文转义成普通字符串（`var styles_default = ".cc-panel-host {…}"`），不会向页面注入 `<style>`，所以和 `?raw` 在这里等价。类型声明集中在 `src/client/raw.d.ts`。
- CSS 保持每行一条声明、选择器与 `{` 之间留空格，`tests/client/styles-source.test.ts` 会拦住被压成一行的写法；测试里匹配单条规则时正则为 `\.cc-x\s*\{`。
- 详情头（`.cc-dockbar`）必须单行不换行：条目 label 可能是一整段助手文字，`.cc-bar` 默认 `flex-wrap:wrap`，一换行就会把 24px 的关闭按钮挤到右边界外、只剩一个空框。现在头部加 `cc-dockbar`（`flex-wrap:nowrap`），标题 `flex:1 1 auto` + 省略号，按钮 `flex:0 0 auto` 且 `line-height:0`，图标在按钮内严格居中（几何实测按钮中心与图标中心重合）。标题文本先用 `detailHead()` 压成一行，空则回退成“条目详情”。
- 排查这类“按钮消失”不要只看截图：先量 `getBoundingClientRect`。这次两次量错都是复现容器的问题（按钮漏了 `cc-dockclose` 类、手写 `<path>` 漏了 `stroke`），不是样式没生效。
- 默认视野：前面的轮次照常逐条列出，但各自收起；只有最新一轮展开（`DEFAULT_OPEN_TURNS = 1`）。不做“把前面收成一条”的折叠行——那样会丢掉每个轮次的 token 与轮次标题。开合状态只有一个来源：`openTurns` 集合，在里面就展开。
- 对账必须“先算后写”：`reconcileOpenTurns(当前快照轮次, 已见轮次, 用户当前选择, keep)` 一次算出完整结果再 `setOpenTurns(next)`。早期写法在 updater 里边读 `seen` 边改 `seen`，而 updater 要到渲染阶段才求值，读到的已经是更新后的 ref，于是首帧就把默认展开冲掉、全部收起；同一批轮次用 `seenKey` 防重（严格模式下 effect 会跑两遍）。
- 视野切换删掉后，取数只保留一个来源：`turns = 0` 走宿主默认窗口，翻页传 `PAGE + 偏移`；“全部历史”那套 `scope` 状态随之收回，避免留一个切不动的状态。
- 详情区不再“点一下长出来”：列表与详情之间是一条 `.cc-split` 分隔线（role=separator），拖动改详情高度、双击复位，夹在 [120px, 70% 视口高] 之间；详情框本身是常驻的圆角卡片，高度由外层 `.cc-dockslot` 给出，内部撑满滚动。
- 行首 tag 必须用自己的 `.cc-tag`，不能借 `.cc-badge`：徽标有内边距与边框，tool 名挂上去会和“已压缩 / 报错”胶囊串样式。注入类显示注入名，工具调用与子调用显示工具名。
- 行的数值列用 `minmax(0,1fr) min-content`，条长上限仍是 52px 并按对数刻度缩放；写死 64px 会在 360px 宽的侧栏里把标签压成一行只剩半句。
- 取数里 `turns=0` 表示“宿主默认窗口”，此时**不下发**该参数；早期无条件下发 `turns=20`，把宿主配置的窗口覆盖成了固定值。翻页是追加（`PAGE + 偏移`），“全部历史”请求 500 轮（宿主路由的截断上限，`windowTurns` 对 0 视为全部，所以不能直接传 0）。
- 主题必须跟随宿主，不能自带一套：早期 `.cc-root` 写死了 `--dsw-alias-*` 的浅色值，暗色模式下整块仍是白底。宿主只在 `<body>` 上切换 `data-ds-dark-theme`（设置里的浅 / 深 / 跟随系统都落到这一个属性），变量定义见 `dsh-client-ui-theme/src/styles/design-platform.css`。刻意不存在的变量：`border-neutral`、`border-subtle`、`accent-primary`——引用它们不会报错，只会取到继承值或空值（空背景 = 色条整条消失）。现在只允许使用宿主真实存在的 `label-primary|secondary`、`bg-layer-1..3`、`bg-mask-3`，其余（描边、强调、报错、条色）用 `--cc-*` 映射到 `--dsw-static-*` 色板，并在 `body[data-ds-dark-theme] .cc-root` 里换成同色板更亮的一档。`tests/client/theme-dark.test.ts` 守住三点：不重定义宿主变量、不引用不存在的宿主变量、硬编码颜色只出现在 `--cc-*` 定义里。
- 条目配色不能在组件里内联解析：内联 `background: var(--x)` 在变量缺失时静默失效，色条和圆点直接消失（用浅色板做本地演练时多次踩到）。行按 `data-tint="user|inject|assistant|call|sub"` 在 CSS 里给自己的 `--cc-color`，圆点与色条只认这一个变量。
- 只有工具调用、没有正文的助手消息不作为“助手输出”展示：那只是调用的载体，标签写成“（仅工具调用）”，并打 `toolCallOnly` 让行按次级文字色、斜体、淡圆点弱化。
- 详情“结果”tab 与工具轨迹同构：渲染结果（模型读到的纯文本）在前，原始结果（进入上下文前的块结构）在后。**调用条目的 seq 指向 `tool/call`，它自己没有结果**，结果在同 `callId` 的 `tool/result` 上（`message.toolCallId` / `message.source.callId`）；早期按 seq 直接取事件，渲染结果退化成调用 JSON。只认“调用 → 结果”一个方向，结果条目自身的详情仍取它自己；调用尚无结果时如实显示“无结果”，不拿调用事件顶替。压缩遮蔽区间用 `shadowRangeOf`（`compaction/*` 的 `shadowedRange` 优先，旧数据才在 replace 的 `surfaceOp` 上）。

## 审查后的修正（正确性）

这一轮把“看起来能跑、实际会错”的地方一次清掉，结论按可复用的教训记：

- **压缩次数按区间归并，不按事件去重**：宿主先写计量事件（`compaction/*` 带 `shadowedRange`）、再写同区间的 replace，这是**同一次压缩**。早期用 `pendingShadow.has(event.seq)` 去重，而比对的 replace 与被记的计量事件 seq 必然不同，集合永远命中不了，同一次压缩被计成 2 次。归并键改成 `${start}-${end}`，计数与 token 扣减都只做一次。
- **遮蔽区间必须在解析入口校验**：会话 jsonl 是磁盘上的外部数据，`endSeq` 写成 `1e15` 或字符串时，下游 `for (seq = start; seq <= end)` 展开会占满 CPU 与内存——实测一条畸形事件就能让测试 worker 直接 SIGABRT。所有区间读取收敛到 `normalizeRange` 一个出口（有限整数、`start <= end`、跨度上限 10 万），非法区间按“没有区间”处理。`compaction/*` 缺 `shadowedRange` 时要回退到它自己的 `surfaceOp`，否则旧数据的整段遮蔽会凭空消失。
- **系统底噪只能计一次**：首轮 step 内、首条用户消息之前的 `developer/message`（工具增量等）早期既加进 `system.tokens`、又作为 `inject` 条目进本轮 `items`，`closeTokens` 与 `totalTokens` 系统性高估。改为底噪只含系统提示词，developer 消息只作为条目出现。夹具里没有 `developer/message`，这条路径当时零覆盖。
- **统计口径统一为“已加载窗口”**：`calls`/`subs` 早期是全会话累计，而 `items`/`defer`/`turnCount` 只算窗口，`turns=1` 时自相矛盾。现在全部按窗口内的条目数算。
- **归属不明必须让位**：`takeoverDecision` 早期只有 `owner.fiber?.state === ACTIVE` 才让位，owner 没有 fiber 或宿主新增状态值时落到 `dispose`，会**销毁别的插件正在提供的压缩服务**。改为默认让位，只有两种证据才算自身残留（`owner === ctx`，或 fiber 明确处于 DISPOSED/UNLOADING），`disposeCompaction` 加硬守卫。卸载登记没有额外加 effect：`owner === ctx` 已覆盖热重载复用同一 ctx 的撞名场景，再加一层会在 inject 回调之外引入新的 effect 注册点。
- **读取失败不等于“不存在”**：store 早期把 `sessions.get` / `snapshotEvents` 的异常全部静默 catch 成 `undefined`，路由回 404，现场只能看到“session not found”，而真正原因进了黑洞。现在读取失败直接抛给路由（回 500 + 诊断），只有确实取不到会话才回 404；一次请求只取一次会话（多次 `get` 之间会话可能被释放，会出现“has 说有、snapshot 取不到”）。事件入口校验 `seq` 为有限整数，非法事件丢弃并记诊断——`NaN` 会让条目 id、遮蔽区间比较与详情查找（`===`）全部失配。
- **两条注册面共用同一套围栏**：早期 `connection.fetch` 上的精确 Fetch 路由直接 `route.answer(request)`，不过只读方法 / 回环 Host / 同源 Origin 校验，鉴权只是“假设成立”；而 `entry.ts` 自己承认注册面与分发面不是同一套作用域。`/api/compact-cat/diag`（带会话 id）也在这条路径上。现在两条注册面过同一个 `fence`，connection 在场但缺 `requestRejection` 时明确 warn。handler 里 URL 构造与围栏判定必须和取数放在**同一个 try**：早期它们在 try 之外，绝对形式的 `req.url` 或 `requestRejection` 抛错会让异常逃出 handler，请求永远挂起。
- **路由安装要幂等**：inject 回调在服务重新提供时可能再次触发、热重载 `apply()` 也可能重入，早期每次都往两个注册表各注册一遍且丢掉上一次的 disposer。现在用 `WeakMap<ctx, disposer>` 先卸后装。
- **列表切换会话要整体重建**：`sessionId` 变化时早期只 abort 旧请求，snapshot / 翻页偏移 / 展开集合 / 选中项全部保留，新会话加载期间仍渲染旧会话的树，选中项还会拿旧 `ref.seq` 去新会话取原文。用 `key={sessionId}` 重建最简单，没有中间态。
- **重试不能靠 ref**：`reload` 写成 `useRef` 并放进依赖数组时，改 ref 不产生 state 更新，effect 不会重跑，“重试”按钮点了没有任何请求发出。改用 `useState` 计数器作依赖。
- **死代码会让按需取数翻倍**：`<dialog>` 没有任何 `showModal()` 调用、永远打不开，但选中行的 effect 仍在每次选中时再发一次 `fetchDetail`，与详情面板重复——直接违反“原文只按需获取”。删掉弹层与那个 effect，只留一处取数。
- **过期响应要检查 aborted**：`catch` 里检查了 `controller.signal.aborted`、`then` 里没检查，A 请求 resolve 后被清理仍会写入。`then` 同样要检查。
- **轮询要有超时与退避**：无超时的挂起请求让 `finally` 永不执行，轮询彻底停摆；成功过一次后失败被静默吞掉，用户看到“冻结的旧数据”。现在加请求超时、指数退避（封顶 30 秒），并在已有数据时提示可能已过期。面板不可见时要有独立的中性状态，不能停在“加载中”再给出“可能没有登录凭据”的误导提示。
- **翻页不能把列表变短**：`turns=0` 走宿主默认窗口（默认 20），早期点一次“加载更早”请求 `PAGE + 偏移 = 20`，宿主配置 `recentTurns > 20` 时已显示的轮次会消失。改用服务端返回的 `turnCount` 计算下一次请求量（不小于已加载 + PAGE）。
- **类型契约只留真实产出的字段**：恒为 0 的 `TokenCount.output`、从不赋值的 `DetailView.decision`、从不产出的 `InfoKind("job")` 与 `VisibleSegment` 全部删除，`TokenCount` 只剩 `input`。`deferStat` 改读条目上已挂的 `policy`，不再重新调 `decide()`——判定一旦有状态或有代价，列表与统计就会分叉。`subCallId` 的文档曾声称“从父调用参数里切片段”，实现只拼了标签，已按实际情况改写。
- **`takeoverPresets` 是预留开关，不是已实现的能力**：`src/host/gate.ts` 全文死代码（无人 import），`installPresetGate` 还往宿主 ctx 直接写 `ctx.compactionGate`。已删除该文件与它的打包入口、导出；保留配置键（既有 profile 与 `cordis.patch.yml` 依赖它），schema 描述改为如实说明当前不接管预设。
- **配置白名单丢弃要留痕**：宿主升级新增压缩选项时，`hostConfig` 的白名单会无声丢弃，表现为“配置没生效”而无从判断。丢弃时记一条诊断列出键名。

### 测试策略的教训

- **“断言源码里含有某字符串”不是行为测试**：`panel-chrome`（数 `className="cc-fold"` 出现次数）、`panel-folded`（断言源码含 `DEFAULT_OPEN_TURNS = 1`）、`row-tag`（正则匹配 `function Row` 片段）、`styles-source`（断言没有超过 160 字符的行）这类测试重构即误报，且完全不验证行为。做法是把可测逻辑抽成纯函数放进独立模块、断言纯函数；只保留两类源码断言——防打包回归（CSS 用 `?inline` 导入）与防主题回归（CSS 变量白名单）。
- **“只断言返回值是函数”的测试等于空转**：`installRoutes` 在没有 webServer 时只断言返回函数，实现整体什么都不做也能过。改成断言“确实没有向任何注册表注册路径”且 disposer 可调用。
- **修复必须做反向验证**：把修复回退一格，确认对应测试变红。区间校验那条回退后直接复现 SIGABRT，证明测试真的抓得住原问题而不是恒真。
- 客户端测试环境是 `environment: "node"`，没有 DOM，且不引入 jsdom / RTL：组件渲染行为靠 `react-dom/server` 做真实渲染断言，其余靠抽出纯函数。
- 边界数据要专门造：夹具里没有 `developer/message`、没有 summary+replace 成对事件、没有 meter、没有 turn=0、没有畸形 seq/区间，这些路径当时全部零覆盖。

## 环境

- 测试 API 必须从 `vite-plus/test` 导入：仓库未直接安装 `vitest`，`"vitest"` 与 `"vp/test"` 都无法解析。
- 日常验证走 npm scripts（`pnpm test` / `pnpm lint` / `pnpm build` / `pnpm check`），不要把 `vp` / `vpr` / `./node_modules/.bin/*` 当成日常入口写进文档或汇报。
- 非 TTY 下 `pnpm check` / `pnpm exec` / `pnpm test <file>` 会触发 pnpm 的依赖状态自检，报 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`（lockfile 与 node_modules 失步）。这是唯一的退化场景：此时逐项执行 `./node_modules/.bin/{vp,tsc,tsx}`，并在结论里说明原因。
- `.npmrc` 把 store 与 cache 指向仓库内的 `.cache/`，删掉后下一次 `pnpm install` 会重建。
- 起隔离验证实例：`DSH_HOME=<repo>/.tmp/verify-home dsh --profile verify --no-open`。`--profile` 是**全局前置参数**，写成 `dsh web --profile verify` 会被当成重复选择 profile 而失败，`DSH_PROFILE` 环境变量则不生效（会静默新建一个空的 `profiles/web` 并启动，看起来像“插件没装上”）。判断是否用对了 profile：看端口是否等于 `profiles/verify/cordis.patch.yml` 里配的端口。
- 浏览器端验证要带 token：`http://127.0.0.1:<port>/?token=<启动打印的 token>` 才会换到会话 cookie；不带 token 一律 401，桌面端那份 cookie 在内存里、不落盘，无法从磁盘取用。
- **重启后首帧的 404 是暂态，不是读取失败**：面板挂载可能早于插件路由注册（宿主 `/api` 前缀对未注册路径回 404），也可能早于会话进入宿主会话表（`store.has` 为 false）。两者刷新一次后必然成功，所以浏览器侧把 404 单独归为“暂态”，在 `PENDING_ATTEMPTS`（3 次，约 14 秒）内静默按基础间隔重试、不写失败状态；超过上限仍 404 才报失败。宿主的 404 必须写诊断，否则分不清“路由没注册”和“会话未就绪”。
- **失败提示按状态码分流**：只有 401/403 才提示“可能没有登录凭据”（`state.errorHintAuth`），其余失败给通用提示。早期无条件显示登录提示，把暂态 404 误导成登录问题。
- 读取错误统一用 `HttpError`（带 `status`），`statusOf` 只从它取状态码；网络错误与超时没有状态码，按普通失败退避。

## 二期 M0：Spike（2026-12-07）

- **可以用安装包里的真实宿主代码离线跑验证**：`ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" <脚本>` 能直接 `import` `app.asar/dsh/node_modules/@deepseek-ai/*`。所以"写入后重载是否过 V4 校验"这类问题不必靠推断，直接用宿主原版 `Session.create()` + `assertReleasedV4Relationships()` 跑。真实会话日志是 concatenated zstd 帧，要按帧扫描逐帧解压（`zlib.zstdDecompressSync`），不能整文件解压。
- **`session.append` 不做 V4 关系层校验**：轮次已关闭后写 replace、`shadowedSeqs` 与当前 surface 切片不符、遮蔽受保护的 `system/message` 头 —— `append` 全部接受，只有重载（V4）才拒绝，且是 `SessionPersistenceCorruptionError`（整个会话无法恢复）。⇒ 这三项必须由插件自己的 guard 实现，不能指望宿主兜底。
- **批量 `session.append(inputs)` 的原子性成立但只覆盖 surface 契约**：非法成员（replace 目标不在 surface、data 含 BigInt）会让整批零写入；逐条 append（官方 pruner 的做法）第一条落盘后第二条失败，append-only 不可回滚。
- **候选判据不能写"无 `sourceEventSeqs`"**：217 个真实会话 / 9934 个 `tool/result` 实测，append 的 `tool/result` 本来就带 `sourceEventSeqs: [tool/call 的 seq]`（9809 个，0 例外）。判据必须是「append + `src` 恰好指向一个 `tool/call`」。
- **插件绝不能写 `session/end-seed`**：孤儿 `compaction/start` 期间任何 `turn/start` 都会让下次读取失败，而 `end-seed` 只在 resume/fork 构造时追加。看似写一条就能解锁 —— 实测 `end-seed{inherited:true}` 会让**完整 restore 直接失败**，`end-seed{}` 会与宿主 resume 的叠成两条。处置是"检测到孤儿 start 就停用本会话压缩 + 告警"。
- **用 `Session.create(seed)` 构造探针会污染判据**：带 seed 的构造器自动追加 `session/end-seed`，把孤儿 `compaction/start` 提前 orphan 化。测这类问题要手工拼连续 seq 后直接调 V4 校验器。
- **`turn-stopping`（serial）与 `pre-step`（waterfall）没有 per-listener containment**：监听器抛错会让**整轮以 error 结束**；`turn-stopping` 返回任何非 `null/false/undefined` 的值会让 serial 提前 bail（后续监听器不执行）。`ctx.sessions.flush` 的 rejection 同理。⇒ 写入点必须全捕获、返回值恒为 `undefined`。
- **`deferLoading` 不能避免 header churn**：`tools/change` 只是 emit、agent-loop 不监听它；churn 来自下次构建请求时比较装配结果与已记录 header，而 `deferLoading` 仍参与 `headerEquals` 逐字段比较。它只能省 provider 侧声明前缀重写。
- **token 两套口径不能混用**：写 `shadowedTokenCount` 必须用 `heuristicTokens`（shadow-price 协议是 O(1) 纯投影折叠，要与自身 append 一致）；触发/保留/收缩判定必须用路由价 `tokens`（宿主 `compactPressure` 用它）。混用会在有图片/文件的会话上大幅漂移。

## 二期 M1：先决修复 + 可回溯底座（2026-12-07）

- **`shadowedRange` 是 surface 位置区间，不是 seq 数值区间**：宿主按位置解析（两个端点各自 `surface.indexOf`，要求 `shadowedSeqs` 精确等于切片），所以 `start` **可以大于** `end`。一期按 `for (seq = start; seq <= end)` 数值展开，在「先小 replace、再宿主大 summary」时整段遮蔽会凭空消失。修复：新增 `src/trajectory/surface.ts` 做增量折叠，遮蔽集合优先取 `shadowedSeqs`，缺失才按端点在折叠出的序列上定位。
- **投影层的"可见工件"与宿主 surface 不是同一个集合**：投影层还要挂 `tool/call` 与 `tool/ptc-dispatch`，但 replace 的端点是宿主 surface 上的节点 seq。折叠必须用投影层口径（含两类调用事件），否则 `indexOf` 定位全错。新数据的 `compaction/*` 事件没有 `surfaceOp`（log-only），不能当 append 推进序列；只有带 `surfaceOp` 的旧数据形态才走 replace 分支。
- **`restored` 必须是独立第三态**：恢复也是一次 replace，"后写为准"会把恢复后的节点仍标成 `prune`。识别靠内容指纹 + 沿遮蔽链回溯到原始事件（restore 遮蔽的是占位节点，直接比占位内容永远不相等）。`originOf` 的方向是"替身 → 它取代的节点"，查询时沿链下溯到第一个非替身事件。
- **原文读取必须账本驱动**：`trajectory/detail.ts` 的 `shadowedText` 按 seq 找原事件，选中我们自己的占位节点时读回的是占位本身。`src/ledger/recall.ts` 先查账本拿 `originalHash`、再读日志校验，返回 `ok / missing / mismatch / unknown-handle` 四态（typed，不是异常）。
- **账本状态机只有四个态、终态不可转移**：`prepared` 是唯一入口，`applied`/`abandoned`/`unknown` 都是终态（append-only 里修正靠追加）。启动对账按 `replaceSeq` 重扫日志——宿主没有"某次 append 是否落盘"的查询 API，唯一真相是日志；日志不可查写 `unknown` 并停用该会话压缩。
- **记录键必须含 `targetSeq`/`replaceSeq`/`generation`**：否则"恢复后再压"会命中旧记录被当成幂等跳过。`replaceSeq` 缺省时用 `-1` 占位保持键稳定。
- **canonical 哈希只覆盖 `message.content`**：外层 `role`/`source`/`toolCallId` 在 restore 时必须与原事件一致（宿主只允许改 `content`），不构成"内容被换过"的判据；含进去反而让等价原文算出不同哈希。键排序用码点比较而非 `localeCompare`（后者随运行时 locale 变化）。
- **账本不可写 ⇒ `LedgerRefusingError`（typed）**：所有压缩以 typed 错误拒绝，transcript 永不被触碰。坏行按行隔离；文件名走字符白名单编码（单射，不碰撞）；文件 0600、目录 0700。
- **反向验证已做**：把 `shadowedSeqsAt` 换回数值展开后 4 个测试变红，恢复后 271 项全绿。

## 二期 M2：策略 + 门禁 + 执行器（2026-12-07）

- **占位不能改 `source.kind`**（修正计划 §4.7）：计划写"占位用自定义 `source.kind`（`compact-cat/placeholder`）"，但宿主的 replace 契约要求**除 `message.content` 外 data 必须深度 JSON 相等**（`assertToolResultRewrite`），改 source 会让 append 直接抛 `tool/result surface replacement may change only content`。占位的身份靠内容文本承载。
- **执行器必须带原事件的完整 `data`**：不能只传 `{ message: { content } }`。`PlannedEdit.originalData` 保存原 data，写入时 `{ ...originalData, message: { ...originalMessage, content } }`；guard 第 8 项校验它与日志一致。
- **guard 第 12 项是 V4 关系层三项**：`turnIsOpen`（tail 无未配对 `turn/end`）、`hasOpenCompaction`（tail 无未配对 `compaction/start`）、protected head 不在 `shadowedSeqs` 内。三项都由 guard 自己实现——`append` 不管，损坏到下次重载才暴露。
- **孤儿 `compaction/start` 让 guard 直接拒绝整批**：不是"跳过这一次"。实测孤儿期间任何 `turn/start` 都会让下次读取失败。
- **`flush` 的三种结果映射到账本三态**：`true` → `applied`；`false`（无持久化监听器）→ `unknown`（不能当已应用）；抛错 → `unknown` 且**必须吞掉**（`turn-stopping` 无 containment，冒泡会让整轮变 error）。
- **批量 append 抛错 ⇒ 账本全部 `abandoned` 且无 `replaceSeq`**：已实测批量失败是零写入，所以 `prepared` 记录里没有 replaceSeq 的那批一定没落盘。
- **记录键含 `targetSeq`/`replaceSeq`/`generation` ⇒ "恢复后再压"是新记录**：真正的幂等靠"目标已不在 surface / 已有 applied 记录"在计划阶段拦掉，不靠记录键碰撞。
- **候选判据与策略层都要有"命中 0 个"的反例测试**：反向验证已做——把判据退回 v2 初稿的"无 `sourceEventSeqs`"后 5 个测试变红；去掉 guard 的 V4 三项后 3 个测试变红。
- **策略层 MVP 只上三条**：`error/keep`（分类守卫，失败输出是诊断线索不能压）、`bash/placeholder`、`noop/keep`（兜底）。`read/stale` 等与 survivor gate 一起在 M6——那时才有第二条 drop 规则。
- **结果分类只看结构信号**：`isError`、`[exit code: N]`、PTC 结果 JSON 的 `exitCode`、`[stderr]`。不靠关键词——"error"/"failed" 在正常输出里到处都是（读一个讲错误码的文件就会误判）。

## 二期 M3：触发 + 配置 + 可观测（2026-12-07）

- **写入点只有一个：`agent/turn-stopping`**（serial、awaited、在 `turn/end` 之前）。三条硬纪律：① 无 per-listener containment，抛错让整轮变 error ⇒ 全捕获；② 返回非 `null/false/undefined` 会让 serial 提前 bail（后续监听器不执行）⇒ 恒返回 `undefined`；③ 不是每轮一次（steer 场景会再触发）⇒ 幂等（候选判据天然排除已替换节点）。
- **配置键只加 6 个**（`compactionEnabled`/`keepRecentTurns`/`minTokens`/`minGainTokens`/`maxEditsPerPass`/`ledgerDir`）。宿主按自身 schema 校验整份插件配置，出现未知键会**整行静默禁用**，每多一个键就多一个"整条插件消失"的失败模式。`urgentRatio` 不进配置（常量 0.9）。
- **`minTokens`/`minGainTokens`/`maxEditsPerPass` 允许 0**（0 = 不设下限），所以不能用一期 `count()`（它把 `< 1` 当非法回退默认）。
- **per-session 诊断是 M3 的验收前置**：一期 `DIAG` 是进程级 40 条环形缓冲，多会话互相挤掉——"为什么这条没被压"在有并发会话时根本查不到。新增 `src/host/diagnostics.ts`（每会话 40 条、最多 32 会话、淘汰最久未写入的）+ `/api/compact-cat/session-diag` 路由。跳过原因用 `SkipReason` 枚举，UI 与诊断共用同一份中文说明。
- **跳过原因必须能落到诊断**：`runPass` 的每个 early-return 都写一条（disabled / below-min-tokens / no-candidates / below-min-gain / guard-rejected / host-compaction-open / turn-closed / ledger-refusing / breaker-tripped / session-unknown / error）。guard 失败时把每项校验编号与目标 seq 都写进消息。
- **计量失败不写**：门禁依赖 `totalTokens`，估算会让"越压越贵"判断失真 ⇒ `measure` 抛错直接 `error` 跳过。
- **启动对账接在 `agent/created`**：悬空的 `prepared` 按 `replaceSeq` 重扫日志；日志不可查 ⇒ 停用该会话压缩（不是"视为已应用"）。
- **触发层与接线都做注入式**：`TriggerDeps` 把宿主能力（读事件、surface、计量、append、flush）全部参数化，所以 28 项测试脱离 DSH 运行。代价是**真实宿主行为仍未被测试覆盖**，只能靠 `.tmp/m0/` 的离线实测。
- **M3 离线实测（真实宿主包）**：`measure` 的 O(surface) 遍历 + clone 在 245 事件 / 56 节点下 0.016 ms；`snapshotEvents` 0.001 ms（走缓存）；`eventAt` 0.012 ms；每次 replace 使 `contentGeneration` 与 `replaceGeneration` **都 +1**；独立 Session 的 `flush` 抛 `not live in this store`（已由 try/catch 兜住）。**仍需活 agent 验证的 6 项**见计划 §6.1.7。

## 二期 M4：UI（2026-12-07）

- **不新建入口**：全部落在现有"压缩轨迹"面板上——状态条在面板顶部，策略信息在详情区新增的"策略"tab。
- **状态条是 M3 验收前置的落地**：显示最近一条诊断（pass / skip / error + 原因全文）、该会话是否已停用、未开启时的设置提示。数据来自 `/api/compact-cat/session-diag`，与轨迹同一节奏轮询，**失败静默**（诊断只是辅助信息，取不到不该让整个面板报失败）。
- **`Decision` 类型漂移了两次，都被测试抓到**：M2 策略层已产出 `placeholder` 而 `trajectory/types.ts` 还只有 `keep | defer`；M4 补 `drop`/`seal` 时发现策略层自己也没声明全。现在两处**同形**（投影层不依赖策略层，所以各声明一次），由 `tests/policy/decision-parity.test.ts` 用 `satisfies` 在**类型层面**长期守住——这类漂移编译期就报，不用等运行时。
- **`restored` 在行内与详情里表现不同**：行内标记只有三个单字（`restored` 归入"留"，因为模型现在看到的就是原文）；详情区必须能说出"已恢复"这层意思，所以另加 `fateKeyOf` 映射到独立文案。
- **样式纪律**：状态条与策略区的每个块都带 `overflow-wrap: anywhere` + `min-width: 0`（360px 窄宽下长跳过原因不能横向溢出）；颜色一律走 `--cc-*` 变量，深色由 `body[data-ds-dark-theme] .cc-root` 覆盖，不硬编码。
- **组件测试用 `react-dom/server` 断言输出内容**，不断言源码类名或常量（WORK_LOG 批评过的反模式）。zh/en 键集合一致性也有测试守住（缺 en 会回退成键名）。
- **`diagEnabled` 的推断**：面板读不到插件配置，所以"已开启"按"诊断里有记录或已停用"推断，否则按未开启显示——二期默认关闭，这样不会误报成已开启。

## 二期 M5：recall 工具 + 恢复（2026-12-07）

- **`recall` 常驻注册**（`agent/created` 注册、`agent/disposed` 注销），不按需注册：S4 静态确证 `tools/change` 只是 emit、agent-loop 不监听它，churn 来自下次构建请求时比较 header ⇒ 按需注册反而每次都制造 `request/header{reason:'change'}` + `developer/message`。`deferLoading: true` 只降 provider 侧声明前缀重写成本，**不能**避免 header 事件。
- **`@deepseek-ai/dsh-tools` 不在 devDependencies 里**（宿主运行时依赖，打包时 `deps.neverBundle` 留外部）⇒ `loadDefineTool` 用变量说明符的动态 import（`import(spec as string)`），让类型检查不解析这个包。
- **`recall` 的输出 schema 只用白名单关键字**：`type/oneOf/properties/required/additionalProperties/items/enum/const` + 注解。有测试遍历 schema 树守卫（注意：`properties`/`items` 的下一层是**属性名**，不是关键字）。
- **额度三层上限 + fail-closed**：单次 / 每轮 / 窗口比例。窗口未知或计数不可读时**拒绝**（`quota-exceeded`）——`recall` 返回的是不可信原文，是明确的注入放大面，fail-open 等于让压缩变成摆设。
- **截断必须给提示留额度**：第一版按 4 字符/token 截断后拼上"已截断"提示，重新估算反而**超出**额度（10 → 13）。现在先扣掉提示的 token 再截正文，并循环收窄直到不超。
- **恢复必须走 marker turn**：`agent.followup(marker)` → `turn/start` → pre-step 里写 prune+replace → 返回 `{kind:'reject'}` → `turn/end{blocked}`。marker 消息不进 transcript 但**永久留在日志里**，所以文本压到最短；`source.kind` 必须是宿主认识的 producer-owned 值（用 `agent-message` + `relay`）。
- **`nextTurn` 必须从日志推算**：V4 要求 `turn/start.turn === nextTurn`，宿主压缩与 resume 补的 closers 都会改变它，不能自己维护计数器。
- **写路由与只读围栏不是同一套**：只读对非 GET/HEAD 直接 405。写围栏要 POST + **强制**同源 Origin（缺失即拒，只读允许缺失）+ `sec-fetch-site: same-origin`（不是 `none`/`same-site`）+ 自定义头（防简单请求 CSRF）+ body 上限 + `Idempotency-Key` + 速率限制（每分钟 6 次）。
- **UI 只发意图**：客户端 POST 后由宿主开启 marker turn，真正的写入在 pre-step 里。客户端永远不能直接改写会话。
- **`PolicyPanel` 不持有 state**：含 hooks 的组件不能被 `renderToStaticMarkup` 直接调用（没有 dispatcher），所以恢复按钮拆成独立子组件，只在 `onRestore` 存在时渲染；测试改用 `createElement` 渲染元素。
- **反向验证**：放宽写围栏的 Origin 强制 + 把额度改 fail-open → 2 个测试变红，恢复后 494 项全绿。

## 插件页配置表单（2026-12-07）

- **宿主插件页没有 schema 自动表单渲染器**。`dsh-settings` 的 `describe()` 会产出表单数据（schema / value / revision），`autoGenerate` 也只是透传字段，但全 asar 里**零个客户端消费者**去画它。插件页的配置表单 100% 来自插件自己往 `plugins.row.config` / `plugins.bundle.config` / `plugins.item` 三个 slot 注册的自绘组件（dsh-context 与 dsh-live-compact 都是这么做的）。
- **slot key 必须是 `<包名>#<行 id>` = `dsh-compact-cat#compaction-spine`**（宿主 `config-ledger.ts` 的 `rowConfigKey`），写错就静默不出「配置」按钮。
- **用 `SettingsFormModel` 而不是自己调 `ctx.remote.settings.mutate`**：它自带 save / discard / resetField、overridden 标记与失败保留草稿。字段定义里数字字段交给宿主的 `settingsNumberField`，布尔/文本字段自己写 `format`/`parse`（宿主没有布尔字段构造器）。
- **primitives 必须走动态 `require`，不能用静态 import**：客户端包在 `__ModuleLoader__.load({ factory(require) })` 里执行，宿主通过那个 `require` 提供 `@deepseek-ai/dsh-client-ui-primitives`。静态 import 会让测试环境直接报 `Could not resolve "@deepseek-ai/dsh-client-ui-primitives"`（实测），也会让产物把它当普通依赖。`vite.config.ts` 的 `neverBundle` 保证产物里留下的是 require 调用，**不打包第二份**（已验证产物无类定义）。
- **布尔字段的非法输入按"清除覆盖"处理**，不写入脏值：`parse` 只认 `true`/`false`，其余（含留空）返回 `{kind:'unset'}`，回落到继承层/默认值。
- **schema 加载失败不能静默降级**：原代码 `static Config = Schema ?? Stock?.Config ?? Engine?.Config`，`Schema` 构造失败时会退到宿主原版的 11 个键 —— 插件自己的 9 个配置项在插件页**完全消失**，而宿主插件行照样显示"已激活"。现在失败时 warn 上报。
- **改 `package.json` 会触发 pnpm 依赖自检**，非 TTY 下报 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`。这是 WORK_LOG 记过的退化场景：逐项执行 `./node_modules/.bin/{vp,tsc}`。

## 侧栏入口重复与配置页不出现（2026-12-07）

- **侧栏两个入口的根因是"两条路径都注册"**：早期注释说两条都注册是为了防时序（better-sidebar 常比本插件晚就绪），但 better-sidebar 会把宿主 tab 类型的 guide 转成自己的卡片 —— 两条都生效就是**导航页出现两个「压缩轨迹」**。现在 `betterSidebar` 服务存在时**只**走它，不存在才回退宿主注册表。
- **profile 的 `guideOrder` 会落盘两条**：宿主把注册结果写进 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `guideOrder`（`dsh-better-sidebar:dsh-compact-cat::better::dsh-compact-cat::better` 与 `dsh-compact-cat::dsh-compact-cat`）。代码改成互斥后，**已落盘的旧条目不会自动消失**，需要手工删掉 `dsh-compact-cat::dsh-compact-cat` 那一行。
- **`withService` 原本完全静默**：注册失败既不抛错也不记诊断，表现为"界面上什么都没有"，无从排查。现在失败进 `console.warn`（客户端没有 diag 通道，浏览器控制台是唯一可查处）。
- **配置页不出现的排查顺序**：`ctx.inject(['configForms'])` 拿不到服务 → `hostPrimitives()` 返回 undefined（`globalThis.require` 不在或形状不对）→ slot key 写错（必须 `<包名>#<行 id>`）→ 宿主没重新加载客户端包。

## 配置页样式错乱：插件页不在 `.cc-root` 里（2026-12-07）

- **样式注入只在侧栏面板里**：`ensureStyle()` 原本写在 `TrajectoryView.tsx`，只有侧栏面板挂载时才注入。插件页的配置表单没有样式，表现为"标签、输入框、说明挤成一行"。
  - ⇒ 注入逻辑抽到 `src/client/style.ts`（`TrajectoryView` 与 `index.tsx` 都要调，放一处会形成循环导入），两处都调。
- **插件页不在 `.cc-root` 里**：侧栏面板的 CSS 变量（`--cc-line` / `--cc-danger` / `--cc-fate-*`）定义在 `.cc-root` 上，插件页没有那个祖先 ⇒ **依赖这些变量的选择器整块失效**。
  - ⇒ `.cc-config` 自带 `--cc-config-line` / `--cc-config-muted`（带 fallback），不引用 `.cc-root` 的变量。有测试守住。
- **`@deepseek-ai/dsh-client-ui-primitives` 在宿主客户端包里取不到**（`globalThis.require` 抛错，它内联进了前端 bundle）⇒ 去掉 primitives 依赖，改用 `configForms.get(ns)` 的 scope（`getSnapshot` / `subscribe` / `set`）自绘控件，与 dsh-context 同一路线。live-compact 依赖 `SettingsFormModel`，同样不工作。
- **`configForms` 必须用属性访问**：`ctx.inject(['configForms'], cb)` 的回调里 `scoped.configForms` 能拿到，`ctx.get('configForms')` 拿不到。
- **slot 用 `plugins.bundle.config`（key = 包名），不是 row**（key = `<包名>#<行 id>`）：宿主渲染条件是 `configured = ledger.bundles.has(openPkg.name)`；row slot 在当前宿主上不出现。
- **`slots.inject` 必须包在 `configForms.whileServed([NS], …)` 里**：它调 `mirror.ensure()`（没有它 scope 拿不到宿主 `describe()` 的快照），并保证只在宿主确实服务本 ns 时才注册 slot。
- **每条 early-return 都要 `report()`**：三处静默 return 让排查只能靠猜。现在成功时也报一条。
- **验证 `describe()` 是否产出本插件的 ns**：临时加只读路由返回 `ctx.get('settings').describe()` 的 ns 列表。实测 23 个 ns 里**含 `compaction-spine`**。验证完必须移除该路由。
- **`Stock.Config` 的 `volatileForm` 是 `undefined`**：宿主原版的 11 个字段全部非 volatile。所以 `static Config = Schema ?? Stock?.Config` 一旦降级，`describe()` 会**整份跳过**（`if (form === undefined) return []`），插件页连配置区块都不会有。这印证了"schema 加载失败必须 warn"的必要性。
- **`dsh web` 隔离验证的做法**：`DSH_HOME=<repo>/.tmp/verify-home dsh --profile web --no-open`；插件写进 `profiles/web/cordis.patch.yml`（**顶层 YAML 数组**）；软链工作区到 `.tmp/verify-home/profiles/web/node_modules/dsh-compact-cat`；端口被占时用 `--patch` 覆盖 `webserver` 的 `host`+`port`（只给 `port` 会报 `$.host missing required value`）。取页面要带 token 且 `curl -L -c/-b` 跟随 303 保留 cookie。

## 门禁

最近一次实测（2026-12-07，退化路径逐项跑通；`pnpm check` 因改 `package.json` 触发 pnpm 非 TTY 自检失败）：

| 项目     | 命令                            | 结果                    |
| -------- | ------------------------------- | ----------------------- |
| 类型     | `./node_modules/.bin/tsc --noEmit` | 通过                 |
| 静态检查 | `./node_modules/.bin/vp lint`   | 0 警告 0 错误（108 文件）|
| 测试     | `./node_modules/.bin/vp test`   | 43 文件 522 项通过      |
| 构建     | `./node_modules/.bin/vp pack`   | 宿主 + 客户端构建成功   |
