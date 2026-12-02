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
import { configSchema, hostConfig, pluginConfig } from "../config/index.js";
import { createStore } from "./store.js";
import { installRoutes, setTraceSink } from "./routes.js";
import { mountService } from "../engine/lifecycle.js";

let Engine: any = null;
let Stock: any = null;
let Schema: any = null;
let loadError: Error | null = null;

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
} catch {
  Schema = null;
}

/** 诊断环形日志：每个进程保留最近 40 条，供 `diag` 路由与启动日志读取。 */
const DIAG: string[] = [];
let diagFile: string | undefined;

export function diagnostics(): readonly string[] {
  return [...DIAG];
}

setTraceSink((message: string) => {
  DIAG.push(`${new Date().toISOString()} ${message}`);
  if (DIAG.length > 40) DIAG.shift();
  try {
    const home = process.env.DSH_HOME ?? `${process.env.HOME ?? ""}/.dsh`;
    diagFile ??= `${home}/compaction-spine/diag.log`;
    mkdirSync(dirname(diagFile), { recursive: true });
    appendFileSync(diagFile, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // 只读目录等情况下忽略。
  }
});

export function remember(ctx: any, message: string): void {
  const line = `${new Date().toISOString()} ${message}`;
  DIAG.push(line);
  if (DIAG.length > 40) DIAG.shift();
  try {
    ctx.logger?.info?.(`[compact-cat] ${message}`);
  } catch {
    // 日志写失败不影响主流程。
  }
  // 落一份到 DSH 目录下的文件：宿主的图形启动看不到终端输出，这是唯一可回溯的记录。
  try {
    const home = process.env.DSH_HOME ?? `${process.env.HOME ?? ""}/.dsh`;
    diagFile ??= `${home}/compaction-spine/diag.log`;
    mkdirSync(dirname(diagFile), { recursive: true });
    appendFileSync(diagFile, `${line}\n`);
  } catch {
    // 写盘失败（只读目录等）不影响激活。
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
      const dispose = installRoutes(
        { webServer, connection, connectionFetch: connection?.fetch },
        store,
        settings.recentTurns,
        scoped.logger ?? ctx.logger,
        [
          {
            path: "/api/compact-cat/diag",
            answer: () =>
              new Response(JSON.stringify({ logs: diagnostics() }), {
                status: 200,
                headers: { "content-type": "application/json; charset=utf-8" },
              }),
          },
        ],
      );
      const faces = hostFaces(scoped);
      remember(
        ctx,
        `路由已装配 webServer=${faces.webServer} connection=${faces.connection} fetch面=${typeof connection?.fetch?.register}`,
      );
      return dispose;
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
      remember(this.ctx, `激活失败：${toError(error).message}`);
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
    installTrajectory(ctx, config);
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
