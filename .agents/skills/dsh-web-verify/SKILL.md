---
name: dsh-web-verify
description: 在不干扰用户当前 DSH 宿主的前提下，用独立 DSH_HOME 起一个隔离的 dsh web 实例验证插件改动。适用于验证宿主接线（agent 事件、slot 注册、路由、配置表单）、复现"界面没有反应"类问题、以及在无浏览器环境下确认注册序列。触发词：dsh web 验证、隔离验证、插件没反应、配置页不出现、slot 注册、宿主接线。
---

# dsh web 隔离验证

验证 DSH 插件改动时，**不要重启或干扰用户当前的宿主**（AGENTS.md 明确禁止）。用独立 `DSH_HOME` 起一个隔离实例。

## 何时用这个 skill

- 改了宿主接线（`agent/*` 事件监听、slot 注册、HTTP 路由、`ctx.tools.register`）
- 改了客户端包（侧栏面板、插件页配置表单、locale）
- 用户报"界面没有反应""配置页不出现""入口重复"
- 需要确认宿主的某个服务/事件在真实运行时可用

**不适用**：纯函数逻辑、账本、策略层 —— 那些用 `pnpm test` 直接测。

## 核心原则

1. **宿主的 `describe()` 正常 ≠ 界面会渲染**。数据层与渲染层是两条独立链路，必须分别验证。
2. **每条 early-return 都要记日志**。静默失败是排查的最大障碍 —— 表现为"界面上什么都没有"，只能靠猜。
3. **对照一个已知可用的插件**。本机 `dsh-context` 的配置页可见，`dsh-live-compact` 不可见 —— 差异就是线索。

## 流程

### 1. 准备隔离环境

```sh
cd <项目根>
mkdir -p .tmp/verify-home
```

软链插件包到隔离 profile 的 `node_modules`（否则宿主解析不到）：

```sh
ln -sfn "$PWD" .tmp/verify-home/profiles/web/node_modules/<包名>
```

### 2. 把插件写进隔离 profile

`.tmp/verify-home/profiles/web/cordis.patch.yml` —— **顶层必须是 YAML 数组**：

```yaml
- insert:
    - id: <条目 id>
      name: <包名>
      config:
        <键>: <值>
```

⚠️ 写成顶层 `- insert:` 之外的形态会报 `end of the stream or a document separator is expected`。

### 3. 启动（端口冲突时换端口）

```sh
DSH_HOME="$PWD/.tmp/verify-home" dsh --profile web --no-open
```

端口被桌面实例占用时，用 `--patch` 覆盖 `webserver` —— **必须同时给 `host` 和 `port`**，只给 `port` 会报 `$.host missing required value`：

```yaml
# .tmp/verify-port.yml
- id: webserver
  name: "@deepseek-ai/dsh-host-webserver"
  config:
    host: 127.0.0.1
    port: 3099
```

```sh
DSH_HOME="$PWD/.tmp/verify-home" dsh --profile web --patch ./.tmp/verify-port.yml --no-open
```

stdout 会打印 `dsh web: http://127.0.0.1:<port>/?token=<token>`。

### 4. 读诊断

插件自己的诊断日志在 `<DSH_HOME>/compaction-spine/diag.log`（本项目）。

用 token 换 cookie 并取页面 —— **必须跟随 303 并保留 cookie**，直接带 `-b` 会拿到 `dsh web authentication required`：

```sh
TOKEN=<从 stdout 取>
curl -s -L -c .tmp/c.txt -b .tmp/c.txt "http://127.0.0.1:<port>/?token=$TOKEN" -o .tmp/page.html
```

客户端包的服务路径是 `modules/client/<包名>/client.js`，页面里以 `<包名>/client.js` 出现在模块清单。

### 5. 无浏览器验证注册序列

`curl` 验证不了 slot 是否真被渲染。用宿主模块表模拟执行客户端包（`.tmp/m0/probe-client.mjs` 的做法）：

```js
globalThis.require = (id) => { /* 模拟宿主模块表 */ }
globalThis.window = { __ModuleLoader__: { load: ({ factory }) => {
  const mod = factory(globalThis.require); mod.apply(fakeCtx)
} } }
eval(readFileSync('lib/client.js', 'utf8'))
```

关键：**模拟 `ctx.inject` 回调里服务只是属性、`get()` 取不到** —— 这样才能复现真实差异。

## 验证宿主数据层

要确认 `settings.describe()` 是否产出本插件的 ns，**临时**加一个只读路由：

```ts
{
  path: "/api/<包名>/settings-probe",
  answer: () => {
    const list = ctx.get?.("settings")?.describe?.() ?? [];
    return new Response(JSON.stringify({
      namespaces: list.map((r) => r.ns),
      hasOurs: list.some((r) => r.ns === "<条目 id>"),
    }), { headers: { "content-type": "application/json; charset=utf-8" } });
  },
}
```

**验证完必须移除**。实测本项目 23 个 ns 里含 `compaction-spine` ⇒ host 侧正常，问题在客户端。

## 收尾

```sh
pkill -f "verify-home"      # 停隔离实例
rm -rf .tmp/verify-home     # 清理（.tmp/ 已在 .gitignore 里）
```


## 离线验证（不需要起实例）

安装包 ASAR 里的宿主包可以直接 import —— 用真实的 `Session` / V4 校验器 / `dsh-settings` 离线跑：

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" <脚本.mjs>
# 脚本里：
const HOST = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/'
const { Session } = await import(HOST + 'dsh-session/lib/index.js')
```

⚠️ 用 `Session.create(seed)` 构造探针会**自动追加 `session/end-seed`**，把孤儿 `compaction/start` 提前 orphan 化 —— 测这类问题要手工拼连续 seq 后直接调校验器。

真实会话日志是 concatenated zstd 帧，要按帧扫描逐帧解压（`zlib.zstdDecompressSync`），不能整文件解压。

## 门禁

`pnpm check`（lint + typecheck + test + build）。改过 `package.json` 会触发 pnpm 非 TTY 自检失败（`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`）—— 这是 WORK_LOG 记过的退化场景：逐项执行 `./node_modules/.bin/{tsc,vp}`，并在结论里说明原因。
