import { describe, expect, it } from "vite-plus/test";
import { PLUGIN_DEFAULTS } from "../../src/config/defaults.js";
import { hostConfig, pluginConfig } from "../../src/config/settings.js";
import { setConfigTrace } from "../../src/config/trace.js";

describe("插件配置", () => {
  it("未配置时使用默认值", () => {
    expect(pluginConfig({})).toEqual(PLUGIN_DEFAULTS);
  });

  it("剥离插件键后保留宿主字段", () => {
    const target = hostConfig({
      takeoverPresets: false,
      inspectorEnabled: false,
      thresholdRatio: 0.7,
    });
    expect(target).toEqual({ thresholdRatio: 0.7 });
  });

  it("读取 schemastery 值对象并拒绝非布尔开关", () => {
    expect(pluginConfig({ takeoverPresets: { get: () => false } }).takeoverPresets).toBe(false);
    expect(pluginConfig({ inspectorEnabled: "yes" }).inspectorEnabled).toBe(true);
    expect(hostConfig({ thresholdRatio: { get: () => 0.5 } }).thresholdRatio).toBe(0.5);
  });

  it("丢弃宿主不认识的键时记一条诊断，列出被丢的键名", () => {
    const lines: string[] = [];
    const restore = setConfigTrace((message) => lines.push(message));
    try {
      const target = hostConfig({
        takeoverPresets: true,
        thresholdRatio: 0.7,
        futureHostKnob: 1,
        anotherUnknown: "x",
      });
      expect(target).toEqual({ thresholdRatio: 0.7 });
      expect(lines.join("\n")).toContain("futureHostKnob");
      expect(lines.join("\n")).toContain("anotherUnknown");
      // 插件自己的键不算“被丢弃的未知键”。
      expect(lines.join("\n")).not.toContain("takeoverPresets");
    } finally {
      restore();
    }
  });

  it("没有未知键时不写诊断", () => {
    const lines: string[] = [];
    const restore = setConfigTrace((message) => lines.push(message));
    try {
      hostConfig({ thresholdRatio: 0.7, inspectorEnabled: false });
      expect(lines).toEqual([]);
    } finally {
      restore();
    }
  });
});
