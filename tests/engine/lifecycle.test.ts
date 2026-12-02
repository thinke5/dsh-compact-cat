import { describe, expect, it } from "vite-plus/test";
import { mountService, takeoverDecision } from "../../src/engine/lifecycle.js";
import { disposeCompaction } from "../../src/host/adapter.js";

/**
 * 最小上下文替身：服务一律用 `get()` 读（插件没在 inject 里声明 compaction，
 * 访问器会抛错，所以替身也不提供访问器）。
 */
function makeCtx(state = 2) {
  const fiber = { state } as { state: number; dispose?: () => Promise<void> };
  const ctx = {
    fiber,
    get: (name: string) => (name === "compaction" ? ctx.compaction : undefined),
    compaction: undefined as unknown,
  };
  return ctx;
}

function service(owner: unknown, spy?: { disposed: number }) {
  return {
    ctx: owner,
    async dispose() {
      if (spy) spy.disposed += 1;
    },
  };
}

describe("压缩服务接管", () => {
  it("没有服务时直接创建", () => {
    expect(takeoverDecision(makeCtx(), undefined)).toBe("create");
  });

  it("服务属于本条目自己（重载残留）时先卸载再重建", () => {
    const ctx = makeCtx();
    expect(takeoverDecision(ctx, service(ctx))).toBe("dispose");
  });

  it("服务属于已卸载的 fiber 时也按残留处理", () => {
    const ctx = makeCtx();
    expect(takeoverDecision(ctx, service({ fiber: { state: 5 } }))).toBe("dispose");
  });

  it("服务由其他活动插件提供时让位", () => {
    const ctx = makeCtx();
    expect(takeoverDecision(ctx, service({ fiber: { state: 2 } }))).toBe("yield");
  });

  it("让位时不创建任何服务", async () => {
    const ctx = makeCtx();
    const current = service({ fiber: { state: 2 } });
    (ctx as unknown as { compaction: unknown }).compaction = current;
    const mounted = await mountService(ctx, () => ({ created: true }));
    expect(mounted).toEqual({ skipped: "busy" });
  });

  it("重载上一次的残留：先卸载旧实例，再创建新实例", async () => {
    const ctx = makeCtx();
    const spy = { disposed: 0 };
    (ctx as unknown as { compaction: unknown }).compaction = service(ctx, spy);
    const mounted = await mountService(ctx, () => ({ created: true }));
    expect(spy.disposed).toBe(1);
    expect(mounted.service).toEqual({ created: true });
  });

  it("卸载失败不会阻止重新创建", async () => {
    const failing = {
      ctx: makeCtx(),
      async dispose() {
        throw new Error("boom");
      },
    };
    await expect(disposeCompaction(failing)).resolves.toBeUndefined();
  });
});
