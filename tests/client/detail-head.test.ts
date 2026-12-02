import { describe, expect, it } from "vite-plus/test";
import { detailHead } from "../../src/client/detail-label.js";

/**
 * 详情头是单行区域：条目名可能是整段正文（截图里那条工具调用的 label 就是），
 * 必须压成一行，否则 `.cc-bar` 会换行把关闭按钮挤出可视区。
 */
describe("详情头标题", () => {
  it("换行与连续空白压成一个空格", () => {
    expect(detailHead("第一行\n第二行", "详情")).toBe("第一行 第二行");
    expect(detailHead("  前面  后面  ", "详情")).toBe("前面 后面");
  });

  it("空标题回退到默认文案", () => {
    expect(detailHead(undefined, "条目详情")).toBe("条目详情");
    expect(detailHead("   \n ", "条目详情")).toBe("条目详情");
  });

  it("正常标题原样保留", () => {
    expect(detailHead("bash 裁剪默认态截图", "条目详情")).toBe("bash 裁剪默认态截图");
  });
});
