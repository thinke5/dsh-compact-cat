import type { PluginConfig } from "./types.js";

/**
 * 插件默认值。这里是运行时与设置界面的唯一来源。
 *
 * `compactionEnabled` 默认 **false**：二期能力可测但不生效，
 * 用户必须在设置里显式开启（灰度要求）。
 */
export const PLUGIN_DEFAULTS: Readonly<PluginConfig> = Object.freeze({
  takeoverPresets: true,
  inspectorEnabled: true,
  recentTurns: 20,

  compactionEnabled: false,
  keepRecentTurns: 1,
  minTokens: 20000,
  minGainTokens: 2000,
  maxEditsPerPass: 32,
  ledgerDir: "",
});

/** 插件私有键；不得透传给宿主压缩引擎。 */
export const PLUGIN_KEYS = new Set(Object.keys(PLUGIN_DEFAULTS));
