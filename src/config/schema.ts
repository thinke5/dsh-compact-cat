import { PLUGIN_DEFAULTS } from "./defaults.js";

/**
 * 官方设置界面按这份 schema 生成表单。
 * schema 工厂来自宿主安装的 schemastery，不打包第二份。
 */
export function configSchema(z: any, stockSchema?: any) {
  const stockFields = stockSchema?.dict ?? {};
  const inherited = Object.fromEntries(
    Object.entries(stockFields).map(([key, field]) => [key, z(field as any).volatile()]),
  );
  return z.object({
    ...inherited,
    takeoverPresets: z
      .boolean()
      .default(PLUGIN_DEFAULTS.takeoverPresets)
      .description("预留：当前不接管预设，压缩行为与宿主原版一致。")
      .volatile(),
    inspectorEnabled: z
      .boolean()
      .default(PLUGIN_DEFAULTS.inspectorEnabled)
      .description("显示压缩检查侧栏；不影响压缩本身。")
      .volatile(),
    recentTurns: z
      .number()
      .default(PLUGIN_DEFAULTS.recentTurns)
      .description("压缩轨迹首屏加载最近多少轮；更早的轮次在界面上按需加载。")
      .volatile(),

    // ── 二期：按轮压缩 ─────────────────────────────────────────
    compactionEnabled: z
      .boolean()
      .default(PLUGIN_DEFAULTS.compactionEnabled)
      .description(
        "启用二期的按轮可回溯压缩（默认关闭）。开启后旧工具结果会被换成带句柄的占位，原文仍在会话日志里可取回。",
      )
      .volatile(),
    keepRecentTurns: z
      .number()
      .default(PLUGIN_DEFAULTS.keepRecentTurns)
      .description("最近 N 个已结束的工具轮原样保留，不参与压缩。")
      .volatile(),
    minTokens: z
      .number()
      .default(PLUGIN_DEFAULTS.minTokens)
      .description("请求压力低于此值时不启动压缩（口径：宿主 totalTokens）。")
      .volatile(),
    minGainTokens: z
      .number()
      .default(PLUGIN_DEFAULTS.minGainTokens)
      .description("一次压缩的净收益下限（token）；低于它就不写，避免越压越贵。")
      .volatile(),
    maxEditsPerPass: z
      .number()
      .default(PLUGIN_DEFAULTS.maxEditsPerPass)
      .description("单次压缩最多改写多少条工具结果。")
      .volatile(),
    ledgerDir: z
      .string()
      .default(PLUGIN_DEFAULTS.ledgerDir)
      .description("压缩账本目录；留空使用 <DSH_HOME>/compaction-spine/ledger。")
      .volatile(),
  });
}
