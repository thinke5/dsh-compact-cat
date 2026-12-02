/**
 * 压缩服务的生命周期。同一个 Loader 条目热重载时，运行上下文会被复用，
 * 上一次加载注册的 `compaction` 还没卸载就再次构造会撞名
 * （`service "compaction" has been registered at <CompactCatEntry>`）。
 * 所以进入激活前先看服务归谁：
 *
 * - 没有服务：直接建。
 * - 服务属于本条目自己（`ctx` 就是当前上下文）或属于已卸载的 fiber：都是残留，先卸再建。
 * - 服务由其他活动插件提供：让位，本插件不注册实现。
 */
import { currentCompaction, disposeCompaction } from "../host/adapter.js";

/** Cordis 的 ACTIVE 状态值：只有处于这个状态的服务才算被别人正常持有。 */
const ACTIVE = 2;

export type Takeover = "create" | "dispose" | "yield";

export function takeoverDecision(ctx: any, current: any): Takeover {
  if (!current) return "create";
  const owner = current.ctx;
  if (!owner || owner === ctx) return "dispose";
  return owner.fiber?.state === ACTIVE ? "yield" : "dispose";
}

export interface Mounted {
  service?: unknown;
  /** 没有注册的原因：`busy` 表示被其他活动插件占着，`failed` 表示构造抛错。 */
  skipped?: "busy" | "failed";
}

/** 按上面的规则创建一个服务；`create` 抛错时把错误交给调用方决定是否回退。 */
export async function mountService(
  ctx: any,
  create: () => unknown,
): Promise<Mounted> {
  const current = currentCompaction(ctx);
  const decision = takeoverDecision(ctx, current);
  if (decision === "yield") return { skipped: "busy" };
  if (decision === "dispose") await disposeCompaction(current);
  return { service: create() };
}
