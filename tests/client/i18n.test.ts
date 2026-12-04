import { describe, expect, it } from "vite-plus/test";
import { DETAIL_MEASURE_KEY, dictFor, measureKey, translatorFor } from "../../src/client/i18n.js";
import { en, zh } from "../../src/client/locales.js";

describe("字典选择", () => {
  it("中文前缀用中文字典，其余用英文", () => {
    expect(dictFor("zh-CN")).toBe(zh);
    expect(dictFor("zh")).toBe(zh);
    expect(dictFor("ZH-Hans")).toBe(zh);
    expect(dictFor("en-US")).toBe(en);
    expect(dictFor("ja")).toBe(en);
  });

  it("拿不到语言时退回中文", () => {
    expect(dictFor(undefined)).toBe(zh);
    expect(dictFor("")).toBe(zh);
  });

  it("翻译器对未知键回退到键名", () => {
    const t = translatorFor("en");
    expect(t("tab.title")).toBe(en["tab.title"]);
    expect(t("nope" as never)).toBe("nope");
  });
});

describe("token 计量口径", () => {
  it("列表按快照的 measurement 选文案", () => {
    expect(measureKey("meter")).toBe("measure.meter");
    expect(measureKey("estimate")).toBe("measure.estimate");
    expect(zh[measureKey("meter")]).toBe("宿主计量");
    expect(zh[measureKey("estimate")]).toBe("字符估算");
    expect(en[measureKey("meter")]).toBe(en["measure.meter"]);
    expect(en[measureKey("estimate")]).toBe(en["measure.estimate"]);
  });

  it("两种口径的文案互不相同", () => {
    expect(zh[measureKey("meter")]).not.toBe(zh[measureKey("estimate")]);
    expect(en[measureKey("meter")]).not.toBe(en[measureKey("estimate")]);
  });

  it("详情固定标注 token 为估算值（中英文都有）", () => {
    expect(zh[DETAIL_MEASURE_KEY]).toBe("token 为估算值");
    expect(en[DETAIL_MEASURE_KEY]).toBe(en["measure.notice"]);
    expect(en[DETAIL_MEASURE_KEY]).toBe("Token counts are estimates");
  });
});
