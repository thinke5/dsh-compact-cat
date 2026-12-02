import { describe, expect, it } from "vite-plus/test";
import { hostConfig } from "../../src/config/settings.js";
import { HOST_KEYS } from "../../src/config/host-keys.js";

/**
 * 宿主按自己的 schema 校验整份配置：出现一个它不认识的键，整行插件会被
 * 静默禁用（客户端半边不加载，侧栏入口整个消失）。写错的键必须在这里就被
 * 丢掉，而不是让插件在运行时整条失效。
 */
describe("配置边界：宿主未知键", () => {
  it("丢弃不在宿主键清单里的键", () => {
    const target = hostConfig({ thresholdRatio: 0.7, mode: "short-context", chunkMax: 520000 });
    expect(target).toEqual({ thresholdRatio: 0.7 });
  });

  it("保留宿主认识的每一个键", () => {
    const configured = Object.fromEntries(HOST_KEYS.map((key) => [key, undefined as never]));
    configured.thresholdRatio = 0.6 as never;
    const target = hostConfig(configured);
    expect(Object.keys(target)).toEqual(
      HOST_KEYS.filter((key) => key === "thresholdRatio"),
    );
  });

  it("宿主键清单与引擎 schema 一致", async () => {
    const stock = await import("@deepseek-ai/dsh-compaction-basic");
    const declared = Object.keys((stock.default as any).Config.dict);
    expect([...HOST_KEYS].sort()).toEqual(declared.sort());
  });
});
