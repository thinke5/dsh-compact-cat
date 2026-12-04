/**
 * 压缩服务的生命周期。同一个 Loader 条目热重载时，运行上下文会被复用，
 * 上一次加载注册的 `compaction` 还没卸载就再次构造会撞名
 * （`service "compaction" has been registered at <CompactCatEntry>`）。
 * 所以进入激活前先看服务归谁：
 *
 * - 没有服务：直接建。
 * - 服务属于本条目自己（`ctx` 就是当前上下文）或属于已明确卸载的 fiber：都是残留，先卸再建。
 * - 其余（其他活动插件提供，或归属不明）：一律让位，本插件不注册实现。
 *
 * 归属不明必须让位：owner 没有 fiber、宿主新增了未知状态值时，我们没有证据证明
 * 那是自己的残留，而强拆会把别的插件正在提供的压缩服务打掉。
 */
import { currentCompaction, disposeCompaction, isOwnResidue } from "../host/adapter.js";

export type Takeover = "create" | "dispose" | "yield";

export function takeoverDecision(ctx: any, current: any): Takeover {
  if (!current) return "create";
  return isOwnResidue(current, ctx) ? "dispose" : "yield";
}

export interface Mounted {
  service?: unknown;
  /** 没有注册的原因：`busy` 表示被其他活动插件占着，`failed` 表示构造抛错。 */
  skipped?: "busy" | "failed";
}

/** 按上面的规则创建一个服务；`create` 抛错时把错误交给调用方决定是否回退。 */
export async function mountService(ctx: any, create: () => unknown): Promise<Mounted> {
  const current = currentCompaction(ctx);
  const decision = takeoverDecision(ctx, current);
  if (decision === "yield") return { skipped: "busy" };
  if (decision === "dispose") await disposeCompaction(current, ctx);
  return { service: create() };
}
