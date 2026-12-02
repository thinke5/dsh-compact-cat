/**
 * 宿主压缩引擎认识的全部配置键。
 *
 * 宿主按自己的 schema 校验整份插件配置：只要出现一个它不认识的键，整行插件
 * 会被判为无效并静默禁用——宿主侧不激活、客户端半边不加载、侧栏入口整个
 * 消失，而界面上只显示“未启用”。所以进引擎之前必须按白名单收敛配置，
 * 写错的键在此丢弃，绝不能把未知键透传给宿主。
 *
 * 清单与 `@deepseek-ai/dsh-compaction-basic` 的 `Config` 保持一致，
 * 由 `tests/config/host-keys.test.ts` 在真实依赖上守住。
 */
export const HOST_KEYS: readonly string[] = Object.freeze([
  "thresholdRatio",
  "headroomTokens",
  "retainRatio",
  "retainTokens",
  "summarizationProvider",
  "summarizationModel",
  "maxTokens",
  "compactionRetries",
  "maxOverflowRetries",
  "modelPolicies",
  "auto",
]);
