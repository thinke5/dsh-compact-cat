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
## 环境

- 测试 API 必须从 `vite-plus/test` 导入：仓库未直接安装 `vitest`，`"vitest"` 与 `"vp/test"` 都无法解析。
- 日常验证走 npm scripts（`pnpm test` / `pnpm lint` / `pnpm build` / `pnpm check`），不要把 `vp` / `vpr` / `./node_modules/.bin/*` 当成日常入口写进文档或汇报。
- 非 TTY 下 `pnpm check` / `pnpm exec` / `pnpm test <file>` 会触发 pnpm 的依赖状态自检，报 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`（lockfile 与 node_modules 失步）。这是唯一的退化场景：此时逐项执行 `./node_modules/.bin/{vp,tsc,tsx}`，并在结论里说明原因。
- `.npmrc` 把 store 与 cache 指向仓库内的 `.cache/`，删掉后下一次 `pnpm install` 会重建。
- 起隔离验证实例：`DSH_HOME=<repo>/.tmp/verify-home dsh --profile verify --no-open`。`--profile` 是**全局前置参数**，写成 `dsh web --profile verify` 会被当成重复选择 profile 而失败，`DSH_PROFILE` 环境变量则不生效（会静默新建一个空的 `profiles/web` 并启动，看起来像“插件没装上”）。判断是否用对了 profile：看端口是否等于 `profiles/verify/cordis.patch.yml` 里配的端口。
- 浏览器端验证要带 token：`http://127.0.0.1:<port>/?token=<启动打印的 token>` 才会换到会话 cookie；不带 token 一律 401，桌面端那份 cookie 在内存里、不落盘，无法从磁盘取用。

## 门禁

最近一次实测（2026-12-03，非 TTY 退化为 `./node_modules/.bin/{tsc,vp}`）：

| 项目     | 命令             | 结果                   |
| -------- | ---------------- | ---------------------- |
| 类型     | `pnpm typecheck` | 通过                   |
| 静态检查 | `pnpm lint`      | 51 文件，0 警告 0 错误 |
| 测试     | `pnpm test`      | 20 文件 87 项通过      |
| 构建     | `pnpm build`     | 宿主 + 客户端构建成功  |
