import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_DETAIL_TAB, DETAIL_TABS } from "../../src/client/detail-tabs.js";
import { en, zh } from "../../src/client/locales.js";

/**
 * 打开详情默认落在“结果”：点条目多半是想看模型实际读到的内容，
 * 早期默认落在“详情”键值摘要上，等于每次都要手动切一次。
 */
describe("详情 tab", () => {
  it("默认选中结果 tab", () => {
    expect(DEFAULT_DETAIL_TAB).toBe("result");
  });

  it("默认 tab 必须在清单里，否则界面会没有高亮的按钮", () => {
    expect(DETAIL_TABS.map(([key]) => key)).toContain(DEFAULT_DETAIL_TAB);
  });

  it("清单无重复键，且每个键在两种语言下都有文案", () => {
    const keys = DETAIL_TABS.map(([key]) => key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const [, label] of DETAIL_TABS) {
      expect(zh[label]).toBeTruthy();
      expect(en[label]).toBeTruthy();
    }
  });
});
