/**
 * 界面语言与 token 计量口径的文案选择。
 *
 * 语言只在首帧取一次（宿主不提供可订阅的语言变化事件），所以选择逻辑做成纯函数，
 * 至少可以复用、可以测；组件侧的限制见 `TrajectoryView` 的注释。
 */
import { en, zh, type LocaleKey } from "./locales.js";

export type Dict = Record<string, string>;
export type Translator = (key: LocaleKey) => string;

/** 语言缺失时退回中文。 */
export function dictFor(lang: string | undefined): Dict {
  // 拿不到语言（无 DOM 或宿主没写 lang）时按中文，不能因为空串匹配不到 zh 就跳到英文。
  if (lang === undefined || lang.length === 0) return zh as Dict;
  return lang.toLowerCase().startsWith("zh") ? (zh as Dict) : (en as Dict);
}

/** 绑定到某个语言的翻译器；未知键回退到键名。 */
export function translatorFor(lang: string | undefined): Translator {
  const dict = dictFor(lang);
  return (key) => dict[key] ?? key;
}

/** 当前界面语言：跟随宿主 `<html lang>`；没有 DOM 时退回中文。 */
export function currentLang(): string | undefined {
  return typeof document === "undefined" ? undefined : document.documentElement.lang;
}

/** 列表里 token 口径的文案键：按快照的 `measurement` 选宿主计量或字符估算。 */
export function measureKey(measurement: "meter" | "estimate"): LocaleKey {
  return measurement === "meter" ? "measure.meter" : "measure.estimate";
}

/**
 * 详情页的 token 口径固定是估算：详情里的 token 由 `trajectory/detail.ts` 按文本长度估出，
 * 不走宿主 meter，所以不管列表是什么口径，详情都必须写明这一点。
 */
export const DETAIL_MEASURE_KEY = "measure.notice" as const satisfies LocaleKey;
