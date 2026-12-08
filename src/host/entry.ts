const NOT_TAKEOVER = "spine: 压缩猫未接管，改用原版压缩。";
const YIELDED = "spine: 已有其他插件提供压缩服务，本插件不注册，轨迹仍可用。";

/**
 * 薄入口：必须先于引擎求值，引擎加载失败也不能把这里抛掉。
 * 配置解析放在这里完成，引擎只接收已经剥离插件键的宿主配置。
 *
 * 轨迹（只读）与压缩引擎彼此独立：路由注册失败只打日志，不影响压缩；
 * 引擎加载失败则回退原版压缩。两者都通过 `install()` 在激活阶段创建，
 * 构造函数本身不 `new` 任何 Cordis 服务——否则加载或卸载中途抛错会把
 * 已经注册的 `compaction` 留在作用域里，热重载下一次就撞名。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { hostFaces, loadCompactionBasic, loadSchema, optionalService } from "./adapter.js";
import { configSchema, hostConfig, pluginConfig, setConfigTrace } from "../config/index.js";
import { createStore } from "./store.js";
import { installRoutes, installWriteRoute, setTraceSink } from "./routes.js";
import { policiesRoute } from "./policies-route.js";
import { createRestoreRoute } from "./restore-route.js";
import { mountService } from "../engine/lifecycle.js";
import { installTrigger } from "./wiring.js";
import type { SessionDiagnostics } from "./diagnostics.js";

let Engine: any = null;
let Stock: any = null;
let Schema: any = null;
let loadError: Error | null = null;
/** schema 构造失败的原因：降级到 Stock.Config 时必须明确上报（否则配置项在插件页静默消失）。 */
let schemaError: Error | null = null;

try {
  const engine = await import("../engine/index.js");
  Engine = engine.default;
} catch (error) {
  loadError = toError(error);
}

try {
  const stock = await loadCompactionBasic();
  Stock = stock.default;
} catch (error) {
  loadError ??= toError(error);
}

try {
  const schema = await loadSchema();
  Schema = configSchema(schema.default, Stock?.Config);
} catch (error) {
  // ⚠️ 不能静默降级到 Stock.Config：那样插件页只会显示宿主原版的 11 个键，
  // 插件自己的 9 个配置项**在界面上完全消失**，而宿主插件行照样显示"已激活"。
  // 现场只会看到"配置页没有我要的开关"，无从判断是 schema 构造失败还是键名写错。
  Schema = null;
  schemaError = toError(error);
}

/** 诊断环形日志：每个进程保留最近 40 条，供 `diag` 路由与启动日志读取。 */
const DIAG: string[] = [];
let diagFile: string | undefined;
let diagDirReady = false;

export function diagnostics(): readonly string[] {
  return [...DIAG];
}

/**
 * 记一条诊断：进环形日志，并落一份到 DSH 目录下的 diag.log。
 *
 * 宿主的图形启动看不到终端输出，落盘是唯一可回溯的记录。
 * `mkdirSync` 只在首次真正要写盘时执行一次，之后每条诊断只追加。
 */
function record(line: string): void {
  DIAG.push(line);
  if (DIAG.length > 40) DIAG.shift();
  try {
    const home = process.env.DSH_HOME ?? `${process.env.HOME ?? ""}/.dsh`;
    diagFile ??= `${home}/compaction-spine/diag.log`;
    if (!diagDirReady) {
      mkdirSync(dirname(diagFile), { recursive: true });
      diagDirReady = true;
    }
    appendFileSync(diagFile, `${line}\n`);
  } catch {
    // 只读目录等情况下忽略：诊断写不进去不能影响主流程。
    diagDirReady = false;
  }
}

setTraceSink((message: string) => {
  record(`${new Date().toISOString()} ${message}`);
});

// config 层只声明"需要诊断通道"，通道在这里注入：两条路径汇到同一处落盘，
// config 不必 import host 的任何模块。
setConfigTrace((message: string) => {
  record(`${new Date().toISOString()} ${message}`);
});

export function remember(ctx: any, message: string): void {
  const line = `${new Date().toISOString()} ${message}`;
  record(line);
  try {
    ctx.logger?.info?.(`[compact-cat] ${message}`);
  } catch {
    // 日志写失败不影响主流程。
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function createEngine(ctx: any, config: any): unknown {
  if (!Engine) throw new Error(loadError?.message ?? "engine missing");
  return new Engine(ctx, hostConfig(config), pluginConfig(config));
}

export function createStock(ctx: any, config: any): unknown {
  if (!Stock) throw new Error(loadError?.message ?? "engine missing");
  return new Stock(ctx, hostConfig(config));
}

/** 上一次路由安装的清理函数：服务重新提供、热重载 apply 重入时都要先卸旧的。 */
const routeDisposers = new WeakMap<object, () => void>();

/** 上一次触发层安装的清理函数：与路由同理，热重载重入时先卸旧的。 */
const triggerDisposers = new WeakMap<object, () => void>();

/** 触发层的 per-session 诊断（面板与诊断路由读跳过原因）。 */
let sessionDiagnostics: SessionDiagnostics | undefined;

/**
 * 当前生效的压缩配置（面板显示"是否开启"与阈值用）。
 *
 * 面板读不到插件配置（那是宿主设置服务的领域），所以由诊断路由回传真实值——
 * 早先客户端靠"诊断里有没有记录"推断是否开启，那在**还没跑过一轮**时必然误报成未开启。
 */
let compactionSettings: { enabled: boolean; minTokens: number; keepRecentTurns: number } | undefined;

/**
 * 当前生效的 marker 轮次入口（写路由用它把恢复意图排进会话）。
 *
 * 与 `compactionSettings` 同生命周期：触发层没装上就没有恢复入口。
 */
let markerTurn: ((sessionId: string, marker: unknown) => boolean) | undefined;

/**
 * 安装二期的按轮压缩触发层。
 *
 * 与轨迹路由一样做成"可选能力 + 幂等安装 + 成对卸载"：
 * 监听器注册失败只写诊断，不影响压缩引擎与只读轨迹。
 */
function installCompactionTrigger(ctx: any, config: any): void {
  try {
    triggerDisposers.get(ctx)?.();
    const settings = pluginConfig(config);
    const handle = installTrigger(ctx, settings, (message: string) => {
      remember(ctx, message);
    });
    sessionDiagnostics = handle.diagnostics;
    markerTurn = (sessionId, marker) => handle.startMarkerTurn(sessionId, marker);
    compactionSettings = {
      enabled: settings.compactionEnabled,
      minTokens: settings.minTokens,
      keepRecentTurns: settings.keepRecentTurns,
    };
    triggerDisposers.set(ctx, () => {
      handle.dispose();
      if (sessionDiagnostics === handle.diagnostics) {
        sessionDiagnostics = undefined;
        compactionSettings = undefined;
        markerTurn = undefined;
      }
    });
  } catch (error) {
    remember(ctx, `按轮压缩触发层未安装：${toError(error).message}`);
  }
}

function installTrajectory(ctx: any, config: any): void {
  const settings = pluginConfig(config);
  if (!settings.inspectorEnabled) {
    ctx.logger?.info?.("[compact-cat] 轨迹已关闭（inspectorEnabled=false）");
    return;
  }
  try {
    const store = createStore(ctx, { recentTurns: settings.recentTurns });
    // webServer 在激活时可能还没就绪：用 inject 等它出现。
    // inject 的回调里不能再注册 effect（宿主报 “Invalid effect”），所以只返回清理函数。
    const install = (scoped: any): (() => void) => {
      const webServer = optionalService(scoped, "webServer");
      // 用外层 ctx 读连接服务：`scoped` 是 inject 回调的上下文，它的 `ctx` 指向注入
      // 作用域，拿到的 connection 与浏览器请求实际分发用的不是同一套作用域。
      const connection =
        optionalService(ctx, "connection") ?? optionalService(scoped, "connection");
      // 幂等：inject 回调可能再次触发、热重载的 apply() 也可能重入。
      // 先把上一次的注册卸掉，否则同一路径会在两个注册表里各留一份旧条目。
      routeDisposers.get(ctx)?.();
      const dispose = installRoutes(
        { webServer, connection, connectionFetch: connection?.fetch },
        store,
        settings.recentTurns,
        scoped.logger ?? ctx.logger,
        [
          // 策略目录：静态数据，面板据此列出"该工具可能应用的策略"。
          policiesRoute(),
          {
            path: "/api/compact-cat/diag",
            answer: () =>
              new Response(JSON.stringify({ logs: diagnostics() }), {
                status: 200,
                headers: { "content-type": "application/json; charset=utf-8" },
              }),
          },
          {
            // per-session 诊断：跳过原因必须能被面板读到，否则首次开启压缩就是"盲开"。
            path: "/api/compact-cat/session-diag",
            answer: (request: Request) => {
              const url = new URL(request.url);
              const sessionId = url.searchParams.get("session");
              if (sessionId === null || sessionId.length === 0) {
                return new Response(JSON.stringify({ error: "missing session" }), {
                  status: 400,
                  headers: { "content-type": "application/json; charset=utf-8" },
                });
              }
              const entries = sessionDiagnostics?.read(sessionId) ?? [];
              const disabled = sessionDiagnostics?.disabled(sessionId) ?? false;
              // enabled 与阈值回传真实配置：客户端不再靠"有没有记录"推断。
              //
              // 触发层没装上时（`compactionSettings` 为空）**不能**塞一组全 0 的假配置：
              // 面板会把 `minTokens=0` 当成真实阈值显示出来，让人以为配置被改成了 0。
              // `installed: false` 让客户端区分"没装"与"装了但阈值是 0"。
              const installed = compactionSettings !== undefined;
              const settings = compactionSettings ?? { enabled: false, minTokens: 0, keepRecentTurns: 0 };
              return new Response(
                JSON.stringify({ session: sessionId, disabled, entries, installed, ...settings }),
                {
                  status: 200,
                  headers: { "content-type": "application/json; charset=utf-8" },
                },
              );
            },
          },
        ],
      );
      // 恢复的写路由：只挂在 connection.fetch 上（带宿主鉴权的那一面）。
      // 它用 POST + writeFence，不能走只读围栏。
      const disposeRestore = installWriteRoute(
        { connectionFetch: connection?.fetch, connection, webServer },
        createRestoreRoute({
          ...(connection === undefined ? {} : { connection }),
          startMarkerTurn: (sessionId: string, marker: unknown) => markerTurn?.(sessionId, marker) ?? false,
          trace: (message: string) => remember(ctx, message),
        }),
        (message) => remember(ctx, message),
      );
      const disposeAll = (): void => {
        routeDisposers.delete(ctx);
        dispose();
        disposeRestore();
      };
      routeDisposers.set(ctx, disposeAll);
      const faces = hostFaces(scoped);
      remember(
        ctx,
        `路由已装配 webServer=${faces.webServer} connection=${faces.connection} fetch面=${typeof connection?.fetch?.register}`,
      );
      return disposeAll;
    };
    if (typeof ctx.inject === "function") {
      // 一次等齐：注入回调里不能再注册 effect，也不能再调用 inject。
      ctx.inject(["webServer", "connection"], (scoped: unknown) => {
        remember(ctx, "webServer/connection 就绪，开始注册路由");
        return install(scoped);
      });
    } else ctx.effect(() => install(ctx), "compact-cat: trajectory routes");
  } catch (error) {
    remember(ctx, `轨迹路由未注册：${toError(error).message}`);
    ctx.logger?.warn?.(`spine: 轨迹路由未注册：${toError(error).message}`);
  }
}

class CompactCatEntry {
  /** webServer 与 connection 是可选能力：缺失时轨迹路由不注册，其余功能照常。 */
  /** 依赖尽量少：缺一个服务整条插件都不会激活，而轨迹只需要会话与计量。 */
  static inject = ["sessions"];
  static Config = Schema ?? Stock?.Config ?? Engine?.Config;

  constructor(
    readonly ctx: any,
    readonly config: any,
  ) {}

  /**
   * 唯一入口。加载器用 `unwrapExports(module)` 拿到本类的**实例**当插件对象
   * （它读的是原型链上的 `apply`），所以安装只能写在这里；cordis 的生命周期钩子
   * 不会被调度，构造里也拿不到可用的服务。
   */
  apply(): void {
    remember(this.ctx, "apply 开始");
    void this.install().catch((error: unknown) => {
      const message = `激活失败：${toError(error).message}`;
      remember(this.ctx, message);
      // 只进诊断会让宿主插件行照样显示“已激活”，现场以为压缩正常。
      // 失败必须以 warn 级别明确上报。
      try {
        this.ctx.logger?.warn?.(`[compact-cat] ${message}`);
      } catch {
        // 日志写失败不影响主流程。
      }
    });
  }

  /**
   * 激活阶段：注册轨迹路由，再按“本插件引擎 → 原版引擎”的顺序建立压缩服务。
   * 已有其他活动插件提供压缩服务时让位，不再注册任何实现。
   */
  async install(): Promise<void> {
    const { ctx, config } = this;
    // 诊断收集：宿主插件行只显示“是否激活”，这里把关键步骤记成一个环形日志，
    // 通过 `GET /api/compact-cat/diag` 暴露出来，便于在真实环境里定位。
    remember(ctx, "install 开始");
    if (schemaError !== null) {
      // 插件页只会显示宿主原版的键，插件自己的配置项消失：必须 warn，不能只进诊断。
      const message = `配置表单不可用：插件自己的配置项不会出现在插件页（${schemaError.message}）`;
      remember(ctx, message);
      ctx.logger?.warn?.(`[compact-cat] ${message}`);
    }
    installTrajectory(ctx, config);
    // 触发层在引擎之前装：它只读会话与计量，不依赖压缩服务。
    // 总开关默认关闭 ⇒ 装了也不会写任何东西。
    installCompactionTrigger(ctx, config);
    const reason = loadError?.message ?? "engine missing";
    if (!Engine && !Stock) throw new Error(NOT_TAKEOVER + reason);
    if (Engine) {
      const mounted = await this.tryMount(() => createEngine(ctx, config));
      if (mounted) return;
    }
    // 本插件引擎不可用时回退原版压缩；原版也建不起来就只能让位。
    const fallback = await this.tryMount(() => createStock(ctx, config));
    if (!fallback) ctx.logger?.warn?.(NOT_TAKEOVER + (loadError?.message ?? "engine missing"));
  }

  /** 建一个服务；被其他插件占用时直接放弃，构造失败时回退原版。 */
  private async tryMount(create: () => unknown): Promise<boolean> {
    const { ctx } = this;
    try {
      const mounted = await mountService(ctx, create);
      if (mounted.skipped === "busy") {
        ctx.logger?.warn?.(YIELDED);
        return true;
      }
      return mounted.service !== undefined;
    } catch (error) {
      ctx.logger?.warn?.(NOT_TAKEOVER + toError(error).message);
      return false;
    }
  }
}

/**
 * 插件对象。加载器用 `unwrapExports(module)` 取到本模块的导出当插件：
 * 它只认对象形态的 `apply`（函数/类会被当成构造器 `new`），
 * 所以入口不再导出类，而是一个带 `inject` 与 `apply` 的普通对象。
 */
const plugin = {
  name: "dsh-compact-cat",
  inject: CompactCatEntry.inject,
  Config: CompactCatEntry.Config,
  apply(ctx: any, config: any): void {
    new CompactCatEntry(ctx, config).apply();
  },
};

export default plugin;
