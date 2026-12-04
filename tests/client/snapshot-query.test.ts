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
      // 返回值必须过运行时校验：给一份最小合法快照。
      return Promise.resolve(
        new Response(
          JSON.stringify({
            session: { id: "s1", title: "" },
            system: { tokens: 0, tools: [] },
            turns: [],
            turnCount: 0,
            earlierTurns: 0,
            compactions: 0,
            stats: { calls: 0, subs: 0, items: 0, totalTokens: 0 },
            defer: { count: 0, tokens: 0, byTool: [] },
            measurement: "estimate",
          }),
          { status: 200 },
        ),
      );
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

  it("服务端返回缺字段时抛带字段名的错误，而不是把 undefined 当成数据", async () => {
    const broken = (): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify({ turns: [] }), { status: 200 }));
    await expect(fetchSnapshot(broken, "s1", 0)).rejects.toThrow(/session/);
  });
});
