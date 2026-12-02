import { describe, expect, it } from "vite-plus/test";
import { fetchSnapshot } from "../../src/client/api.js";

/**
 * `turns` 是本面板额外的翻页量，0 表示“宿主默认窗口”。
 * 早期无条件下发 `turns=20`，把宿主配置的默认窗口覆盖成了固定值。
 */
function recorder(): { urls: string[]; fetchImpl: (input: string) => Promise<Response> } {
  const urls: string[] = [];
  return {
    urls,
    fetchImpl: (input: string) => {
      urls.push(input);
      return Promise.resolve(new Response("{}", { status: 200 }));
    },
  };
}

describe("快照取数的轮数参数", () => {
  it("turns 为 0 时不带该参数，走宿主默认窗口", async () => {
    const { urls, fetchImpl } = recorder();
    await fetchSnapshot(fetchImpl, "s1", 0);
    expect(urls[0]).toBe("/api/compact-cat/trajectory?session=s1");
  });

  it("turns 大于 0 时原样下发", async () => {
    const { urls, fetchImpl } = recorder();
    await fetchSnapshot(fetchImpl, "s1", 40);
    expect(new URL(urls[0] ?? "", "http://localhost").searchParams.get("turns")).toBe("40");
  });
});
