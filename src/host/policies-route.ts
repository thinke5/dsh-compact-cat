/**
 * 只读路由 `/api/compact-cat/policies`：返回策略目录。
 *
 * 面板的「策略」tab 要回答"这个工具可能被哪些策略处理"。这条路由是纯静态数据
 * （不读会话、不读磁盘），所以不依赖 store，也不带 session 参数。
 *
 * 为什么要在宿主侧算而不是客户端内置一份：策略表是插件实现的一部分，
 * 客户端包里再抄一份就会漂移（M2/M4 的 `Decision` 漂移过两次，代价是运行时才发现）。
 * 客户端仍然自己做一次运行时校验，但**不再自己定义**策略清单。
 *
 * 跨候选表（`cross-candidate.ts`）走静态 import：这条路由只在宿主侧执行，
 * 不会把 `identity` / `survivor-gate` 拖进客户端包。
 */
import { POLICIES_PATH, buildCatalog } from "../policy/catalog.js";
import { CROSS_CANDIDATE_POLICIES } from "../policy/cross-candidate.js";

export function policiesRoute(): { path: string; answer(request: Request): Response } {
  return {
    path: POLICIES_PATH,
    answer(request: Request) {
      // 围栏已由 `installRoutes` 统一施加（只读方法、回环 Host、同源 Origin）；
      // 这里只处理查询参数：带 `tool` 时回该工具的子集，不带时回全表。
      const url = new URL(request.url);
      const tool = url.searchParams.get("tool") ?? undefined;
      const catalog = buildCatalog(CROSS_CANDIDATE_POLICIES);
      const body =
        tool === undefined || tool.length === 0
          ? catalog
          : {
              ...catalog,
              // `match: false` 的条目也返回：面板要能显示"这个工具有哪些策略不适用"，
              // 但只在请求方明确要了 `tool` 时才带上这一层。
              policies: catalog.policies.map((entry) => ({
                ...entry,
                match: entry.tools.includes("*") || entry.tools.includes(tool),
              })),
            };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      });
    },
  };
}
