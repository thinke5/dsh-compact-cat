/**
 * 客户端读取可选服务。
 *
 * 宿主只为 `static inject` 里声明过的服务挂访问器，其余一律抛
 * `cannot get property "…" without inject`。侧栏 tab 的主体渲染在 slot 里，
 * 那里抛出的异常会被宿主记成 `slot entry crashed in 'sidebar.right.pane.tab'`，
 * 界面上表现为“tab 打开了但正文一片空白”。所以可选服务一律走 `ctx.get`。
 */
export function optionalService<T = unknown>(ctx: unknown, name: string): T | undefined {
  try {
    const get = (ctx as { get?: (key: string) => unknown } | undefined)?.get;
    if (typeof get !== "function") return undefined;
    return get.call(ctx, name) as T | undefined;
  } catch {
    return undefined;
  }
}
