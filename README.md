# DSH Compact Cat

DeepSeek Harness 原位上下文压缩插件。当前为**基础骨架**：保留可安装、可构建、可测试的工程结构与最小接入点，尚未实现任何自定义压缩逻辑。

> 骨架阶段插件直接继承宿主原版压缩引擎（`@deepseek-ai/dsh-compaction-basic`），压缩行为与宿主一致。不要和另一个接管 compaction 的插件同时启用。

## 现状

| 模块                     | 状态                                                                       |
| ------------------------ | -------------------------------------------------------------------------- |
| `src/host/entry.ts`      | 薄入口：解析配置、注册只读轨迹路由、构造引擎；引擎加载失败时回退原版压缩   |
| `src/host/adapter.ts`    | 上游 DSH 依赖的唯一收敛点                                                  |
| `src/host/store.ts`      | 轨迹取数：会话事件 → 上下文树、按 seq 取原文（只读）                       |
| `src/host/routes.ts`     | 只读 HTTP 路由 `/api/compact-cat/trajectory` 与 `/api/compact-cat/detail`  |
| `src/trajectory/`        | 纯函数投影（轮次 → 工具 / 注入 → 子调用）、token 估算、详情、策略接口骨架 |
| `src/host/gate.ts`       | 预设接管闸门骨架，仅记录开关，不重写预设                                   |
| `src/engine/index.ts`    | 引擎骨架，直接继承原版压缩引擎                                             |
| `src/config/`            | 插件私有配置键（`takeoverPresets`、`inspectorEnabled`、`recentTurns`）     |
| `src/client/`            | 右侧栏“压缩轨迹”tab：上下文树、统计、详情弹层、按需拉原文                  |
| `src/cli.ts`             | 命令行骨架                                                                 |
| `tests/`                 | 配置、投影与路由的单元测试                                                 |

## 一期：压缩轨迹

右侧栏的“压缩轨迹”tab 按“轮次 → 工具 / 上下文注入 → 子调用”展示当前会话模型可见的上下文，以及每一段占多少 token。

- 数据由 host 计算，客户端轮询两个只读路由：`/api/compact-cat/trajectory?session=<id>&turns=<N>` 返回上下文树，`/api/compact-cat/detail?session=<id>&seq=<n>&sub=<子调用>` 按需返回单条原文。
- 首屏默认最近 `recentTurns` 轮（默认 20），列表顶部可继续加载更早的轮次；统计只算已加载部分。
- 被压缩（`surfaceOp: replace`）过的原文仍列出，标灰并在详情里从会话日志读回。
- token 优先使用宿主 `tokenMeter` 的计量，缺失时按 4 字符 1 token 估算并在界面上注明。
- 一期不做任何压缩：策略接口已预留，所有工具与子调用都判定为 `defer`（未覆盖），统计在“未覆盖候选”一栏，供二期挑选要写的策略。
- 原文只按需读取，一律按文本渲染，不当作 HTML。

## 开发

```sh
pnpm install
pnpm typecheck     # tsc --noEmit
pnpm test          # vp test
pnpm lint          # vp lint，含类型检查
pnpm build         # vp pack，生成宿主与客户端产物到 lib/
pnpm check         # lint + typecheck + test + build
```

不设单文件行数上限：按职责拆分模块即可，门禁不再校验文件体积。说明文本与提交信息使用简体中文。

## 致谢

压缩引擎继承自宿主原版；旧实现与设计参考了 Live Compact（MIT）及 DSH Context、Mnemon 的公开做法。许可见 [LICENSE](LICENSE)。
