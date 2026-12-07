/**
 * 所有上游 DSH 依赖都收敛在这里，其它文件不出现 DSH 包名。
 * 上游版本变化时只需要改这一个文件。
 */
export const STOCK_ENGINE = "@deepseek-ai/dsh-compaction-basic";

export const loadCompactionBasic = (): Promise<any> => import("@deepseek-ai/dsh-compaction-basic");

/** 官方设置界面读的是 schemastery schema，构造器同样从这里取。 */
export const loadSchema = (): Promise<any> => import("@deepseek-ai/schemastery");

/**
 * `ctx.tools.register(definition)` 接受的定义形状。
 *
 * ⚠️ **不能 import `@deepseek-ai/dsh-tools`**：它不是本插件的依赖，宿主也不把它放进
 * 插件运行时的可解析范围——实测注册时直接报
 * `Cannot find package '@deepseek-ai/dsh-tools' imported from …`。
 *
 * `register` 只需要**普通对象**：`{ name, description, parameters,
 * output: { schema, render }, execute }`（`dsh-tools/src/index.ts` L128–153
 * 只校验 `output.render` 是函数、`output.schema` 合法、`timeoutMs` 为正）。
 * `defineTool` 只是类型辅助，运行时不需要。
 */
export interface ToolDefinitionLike {
  name: string;
  description: string;
  parameters: unknown;
  output: { schema: unknown; render(args: unknown, value: never): unknown };
  deferLoading?: true;
  timeoutMs?: number;
  execute(args: never, exec: unknown): Promise<unknown>;
}

/**
 * 读取 `ctx.tools`（工具注册服务）。
 *
 * 必须走 `ctx.get`：宿主只为 `static inject` 里声明过的服务挂访问器，
 * `tools` 不在本插件的注入清单里，`ctx.tools` 会抛
 * `cannot get property "tools" without inject`。
 */
export function toolsOf(ctx: any): any {
  const tools = optionalService(ctx, "tools");
  return tools && typeof tools.register === "function" ? tools : undefined;
}

/** 会话事件与序号类型。 */
export type { Session, SessionEvent, SessionSeq } from "@deepseek-ai/dsh-session";
import type { Session } from "@deepseek-ai/dsh-session";

/** 占用测量：有 tokenMeter 时用宿主计量，没有时退回字符估算。 */
export type TokenMeterLike = {
  measure(session: Session): { nodes: readonly { seq: number; tokens: number }[] };
};

/**
 * 读取当前作用域里的压缩服务（`ctx.compaction`）。
 * 用于热重载时清掉上一次加载残留的实例：同一 Loader 条目重载会复用同一个
 * Cordis 上下文，旧实例没有卸载前，直接构造新服务会报
 * `service "compaction" has been registered at <...>`。
 */
export function currentCompaction(ctx: any): any {
  // compaction 不在插件 inject 里（引擎自己会注册它），只能用 get() 读。
  try {
    return typeof ctx?.get === "function" ? ctx.get("compaction") : undefined;
  } catch {
    return undefined;
  }
}

/** Cordis 的 fiber 状态：ACTIVE 之外，只有明确进入卸载流程的才算残留。 */
const ACTIVE = 2;
const UNLOADING = 5;
const DISPOSED = 4;

/**
 * 能否证明这个压缩服务是本插件自己的残留。
 *
 * 只有两种证据：owner 就是当前上下文（本条目自己），或 owner 的 fiber 明确处于
 * 已卸载态。其余一律视为“归属不明”——可能是别的插件正在提供的服务，
 * 强拆会直接把别人的压缩服务打掉，所以必须让位。
 */
export function isOwnResidue(instance: any, self: any): boolean {
  const owner = instance?.ctx;
  if (!owner || self === undefined) return false;
  if (owner === self) return true;
  const state = owner.fiber?.state;
  return state === DISPOSED || state === UNLOADING;
}

/**
 * 卸载一个由插件自己创建的压缩服务实例：调 dispose，并清掉它注册的 Cordis 提供。
 *
 * 守卫是硬性的：无法证明是自身残留时什么都不做，绝不对他人 ACTIVE 的服务调 dispose。
 */
export async function disposeCompaction(instance: any, self?: any): Promise<void> {
  if (!instance) return;
  if (!isOwnResidue(instance, self)) return;
  try {
    await instance.dispose?.();
  } catch {
    // 卸载失败已记录在上下文日志里，这里不再放大。
  }
  try {
    // 状态值 2 是 Cordis 的 ACTIVE；其余状态说明实例已经卸载过。
    if (instance.ctx?.fiber?.state === ACTIVE) await instance.ctx.fiber.dispose();
  } catch {
    // 同上：卸载失败不应阻止重新加载。
  }
}

/**
 * 宿主上下文上是否有 webServer / connection 服务（状态日志用）。
 * 一律走 `get()`：未在插件 `inject` 里声明的服务，`ctx.webServer` 这类访问器会抛
 * “cannot get property … without inject”，而 `get()` 只是返回 undefined。
 */
export function hostFaces(ctx: any): { webServer: boolean; connection: boolean } {
  const get = (name: string): unknown => {
    try {
      return typeof ctx?.get === "function" ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  };
  return { webServer: Boolean(get("webServer")), connection: Boolean(get("connection")) };
}

/** 读取一个可选服务；未声明 inject 或未就绪时返回 undefined。 */
export function optionalService(ctx: any, name: string): any {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 宿主上下文上读取 tokenMeter。
 *
 * 必须走 `ctx.get`：宿主只为 `static inject` 里声明过的服务挂访问器，
 * `tokenMeter` 不在注入清单里，`ctx.tokenMeter` 会抛
 * `cannot get property "tokenMeter" without inject`，把整条轨迹投影打成 500。
 */
export function tokenMeterOf(ctx: any): TokenMeterLike | undefined {
  const meter = optionalService(ctx, "tokenMeter");
  return meter && typeof meter.measure === "function" ? (meter as TokenMeterLike) : undefined;
}
