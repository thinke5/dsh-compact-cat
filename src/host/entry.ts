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
import { hostFaces, loadCompactionBasic, loadSchema, optionalService } from "./adapter.js";
import { configSchema, hostConfig, pluginConfig } from "../config/index.js";
import { createStore } from "./store.js";
import { installRoutes } from "./routes.js";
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
    // webServer 在激活时可能还没就绪，用 inject 等它出现再注册（条目整体重跑）。
    const install = (scoped: any): void => {
      const webServer = optionalService(scoped, "webServer");
      // connection 与 webServer 同时提供；它还没到时只注册兜底的 webServer 路由。
      const connection = optionalService(scoped, "connection");
      const dispose = installRoutes(
        { webServer, connection, connectionFetch: connection?.fetch },
        store,
        settings.recentTurns,
        scoped.logger ?? ctx.logger,
      );
      scoped.effect(() => dispose, "compact-cat: trajectory routes");
      const faces = hostFaces(scoped);
      (scoped.logger ?? ctx.logger)?.info?.(
        `[compact-cat] 轨迹路由已装配 webServer=${faces.webServer} connection=${faces.connection}`,
      );
    };
    // 等 webServer 与 connection 都就绪后再注册：两者由同一次激活提供，缺一不可。
    if (typeof ctx.inject === "function") ctx.inject(["webServer"], install);
    else install(ctx);
  } catch (error) {
    ctx.logger?.warn?.(`spine: 轨迹路由未注册：${toError(error).message}`);
  }
}

export default class CompactCatEntry {
  /** webServer 与 connection 是可选能力：缺失时轨迹路由不注册，其余功能照常。 */
  static inject = ["llm", "tokenMeter", "sessions"];
  static Config = Schema ?? Stock?.Config ?? Engine?.Config;

  constructor(readonly ctx: any, readonly config: any) {}

  /**
   * 激活阶段：注册轨迹路由，再按“本插件引擎 → 原版引擎”的顺序建立压缩服务。
   * 已有其他活动插件提供压缩服务时让位，不再注册任何实现。
   */
  async install(): Promise<void> {
    const { ctx, config } = this;
    ctx.logger?.info?.("[compact-cat] install 开始");
    console.error?.("[compact-cat] install 开始");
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
