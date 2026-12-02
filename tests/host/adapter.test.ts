import { describe, expect, it } from "vite-plus/test";
import { tokenMeterOf } from "../../src/host/adapter.js";

/**
 * 宿主只在插件 `static inject` 里声明过的服务上挂访问器；其余一律抛
 * `cannot get property "…" without inject`。`tokenMeter` 不在注入清单里，
 * 用 `ctx.tokenMeter` 读会让轨迹投影整个抛错、路由回 500，所以只能走 `ctx.get`。
 */
describe("tokenMeter 读取", () => {
  it("未在 inject 声明时也不抛错，改用 ctx.get", () => {
    const meter = { measure: () => ({ nodes: [] }) };
    const guarded = {
      get: (name: string) => (name === "tokenMeter" ? meter : undefined),
      get tokenMeter(): unknown {
        throw new Error('cannot get property "tokenMeter" without inject');
      },
    };
    expect(tokenMeterOf(guarded)).toBe(meter);
  });

  it("宿主没有该服务时返回 undefined", () => {
    expect(tokenMeterOf({ get: () => undefined })).toBeUndefined();
    expect(tokenMeterOf(undefined)).toBeUndefined();
  });

  it("服务形状不对时返回 undefined", () => {
    expect(tokenMeterOf({ get: () => ({ measure: 1 }) })).toBeUndefined();
  });
});
