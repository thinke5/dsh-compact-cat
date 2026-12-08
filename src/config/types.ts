/** 插件对宿主公开的配置表面。插件字段与宿主原版字段分开维护。 */
export interface ConfigSource {
  [key: string]: unknown;
}

/** 压缩猫自身的插件开关；默认全部保持宿主原版行为。 */
export interface PluginConfig {
  /** 预留开关：当前不接管预设，压缩行为与宿主原版一致。 */
  takeoverPresets: boolean;
  /** 是否显示压缩检查侧栏。 */
  inspectorEnabled: boolean;
  /** 首屏加载最近多少轮；更早的轮次按需加载。 */
  recentTurns: number;

  // ── 按轮可回溯压缩 ──────────────────────────────────────────
  /** 二期总开关（灰度）；默认关闭，压缩行为与一期完全一致。 */
  compactionEnabled: boolean;
  /** 最近 N 个已结束的工具轮原样保留。 */
  keepRecentTurns: number;
  /** 低于此请求压力不启动（口径：`totalTokens`）。 */
  minTokens: number;
  /** 一次 pass 的净收益下限（token）。 */
  minGainTokens: number;
  /** 单次 pass 的写入条数上限。 */
  maxEditsPerPass: number;
  /** 账本目录；留空用 `<DSH_HOME>/compaction-spine/ledger`。 */
  ledgerDir: string;
}
