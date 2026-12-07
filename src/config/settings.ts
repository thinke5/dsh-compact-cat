import { PLUGIN_DEFAULTS, PLUGIN_KEYS } from "./defaults.js";
import { HOST_KEYS } from "./host-keys.js";
import { writeConfigTrace } from "./trace.js";
import type { ConfigSource, PluginConfig } from "./types.js";

/** 宿主配置可能是 schemastery 的值对象，读取时统一取值。 */
export function plain(value: unknown): unknown {
  if (value && typeof value === "object" && "get" in value && typeof value.get === "function") {
    const get = (value as { get: () => unknown }).get;
    return get.call(value);
  }
  return value;
}

/**
 * 把插件键从宿主配置里剥离，其余宿主认识的字段原样交给压缩引擎。
 *
 * 只放行 `HOST_KEYS`：宿主会因为一个未知键把整行插件判为无效并禁用，
 * 那份静默失效比“少一个配置项”严重得多。
 *
 * 被丢掉的键不是无声无息的：记一条诊断，列出键名，否则宿主新增配置后
 * 现场只会看到“配置没生效”，无从判断是键名不认识还是值被剥离。
 */
export function hostConfig(config: ConfigSource = {}): ConfigSource {
  const next: ConfigSource = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(config ?? {})) {
    if (PLUGIN_KEYS.has(key)) continue;
    if (!HOST_KEYS.includes(key)) {
      dropped.push(key);
      continue;
    }
    const current = plain(value);
    if (current != null) next[key] = current;
  }
  if (dropped.length > 0) {
    writeConfigTrace(`宿主配置里有未识别的键，已丢弃：${dropped.join("、")}`);
  }
  return next;
}

/** 读取插件自身设置；未配置时使用默认值。 */
export function pluginConfig(config: ConfigSource = {}): PluginConfig {
  return {
    takeoverPresets: flag(config?.takeoverPresets, PLUGIN_DEFAULTS.takeoverPresets),
    inspectorEnabled: flag(config?.inspectorEnabled, PLUGIN_DEFAULTS.inspectorEnabled),
    recentTurns: count(config?.recentTurns, PLUGIN_DEFAULTS.recentTurns),

    compactionEnabled: flag(config?.compactionEnabled, PLUGIN_DEFAULTS.compactionEnabled),
    keepRecentTurns: count(config?.keepRecentTurns, PLUGIN_DEFAULTS.keepRecentTurns),
    // minTokens / minGainTokens / maxEditsPerPass 允许 0（0 = 不设下限），
    // 所以不能用 count()（它把 < 1 当非法）。
    minTokens: amount(config?.minTokens, PLUGIN_DEFAULTS.minTokens),
    minGainTokens: amount(config?.minGainTokens, PLUGIN_DEFAULTS.minGainTokens),
    maxEditsPerPass: amount(config?.maxEditsPerPass, PLUGIN_DEFAULTS.maxEditsPerPass),
    ledgerDir: text(config?.ledgerDir, PLUGIN_DEFAULTS.ledgerDir),
  };
}

function count(value: unknown, fallback: number): number {
  const current = plain(value);
  if (typeof current !== "number" || !Number.isFinite(current) || current < 1) return fallback;
  return Math.floor(current);
}

/** 非负数量：0 合法（表示"不设下限"），负数与非法值回退默认。 */
function amount(value: unknown, fallback: number): number {
  const current = plain(value);
  if (typeof current !== "number" || !Number.isFinite(current) || current < 0) return fallback;
  return Math.floor(current);
}

function text(value: unknown, fallback: string): string {
  const current = plain(value);
  return typeof current === "string" ? current : fallback;
}

function flag(value: unknown, fallback: boolean): boolean {
  const current = plain(value);
  return typeof current === "boolean" ? current : fallback;
}
