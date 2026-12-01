import type { ComponentType } from "react";
import { TabErrorBoundary, TrajectoryView } from "./TrajectoryView.js";
import { en, zh } from "./locales.js";

export const NAMESPACE = "compact-cat";
export const PACKAGE_NAME = "dsh-compact-cat";
/** tab 类型的实现身份，同时也是 `sidebar.right.pane.tab` 里内容注册的键。 */
export const TAB_ID = PACKAGE_NAME;
/** 打开该页的 kind；导航到它即打开本插件页。 */
export const TAB_KIND = "compact-cat";

/** 宿主生命周期句柄：可调用，也可调用 dispose()。 */
export interface Disposable {
  (): void;
  dispose?(): void;
}

export interface ClientContext {
  locale: {
    register(namespace: string, dicts: Record<string, Record<string, string>>): Disposable;
  };
  slots: {
    inject(name: string, register: () => Disposable): Disposable;
    register(options: { name: string; key: string; locale?: string }, component: ComponentType<any>): Disposable;
  };
  sidebarRightTabs?: {
    register(definition: {
      id: string;
      kind: string;
      title: string;
      priority?: "extension" | "builtin" | "fallback";
    }): Disposable;
  };
  effect(callback: () => void | Disposable, label?: string): unknown;
}

export const name = PACKAGE_NAME;
/** 右侧栏的 tab 注册表与 locale 是必需能力；缺少时不注册，避免拖垮整个客户端树。 */
export const inject = ["slots", "locale"];

export interface TabInfo {
  sideSessionId?: string;
  tab?: {
    sessionId?: string;
    visible?: boolean;
    actions?: { openTab?(kind: string): void };
  };
}

/** 未挂进宿主会话树时，宿主用独立的 props 注入口；两条路径都取了才认。 */
type Injected = { useTabInfo?: () => TabInfo } & TabInfo;

/** tab 标题跟随界面语言（宿主 locale 未就给中文名）。 */
function tabTitle(): string {
  const lang = typeof document === "undefined" ? "zh" : document.documentElement.lang;
  return lang.toLowerCase().startsWith("zh") ? zh["tab.title"] : en["tab.title"];
}

/** 把宿主的会话信息送进组件：优先用 useTabInfo，其次用直接注入的 props。 */
function viewOf(props: Injected, root: { sidebarRight?: { openTab?(kind: string): void } }) {
  const info = props.useTabInfo !== undefined ? props.useTabInfo() : props;
  const sessionId = info?.tab?.sessionId ?? info?.sideSessionId;
  const actions = info?.tab?.actions;
  const fallback = root.sidebarRight;
  const openTab =
    actions?.openTab === undefined
      ? fallback?.openTab === undefined
        ? undefined
        : (): void => fallback.openTab?.(TAB_KIND)
      : (): void => actions.openTab?.(TAB_KIND);
  return <Shell sessionId={sessionId} openTab={openTab} visible={info?.tab?.visible ?? true} />;
}

function Shell({ sessionId, openTab, visible }: { sessionId: string | undefined; openTab?: () => void; visible: boolean }) {
  return <TrajectoryView sessionId={sessionId} openTab={openTab} visible={visible} />;
}

export function apply(ctx: ClientContext): void {
  const root = ctx as ClientContext & { sidebarRight?: { openTab?(kind: string): void } };
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }), "compact-cat: dictionaries");
  ctx.effect(() => {
    const tabs = ctx.sidebarRightTabs;
    if (tabs === undefined) return () => {};
    return tabs.register({ id: TAB_ID, kind: TAB_KIND, title: tabTitle(), priority: "extension" });
  }, "compact-cat: tab type");
  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register(
          { name: "sidebar.right.pane.tab", key: TAB_ID, locale: NAMESPACE },
          (props: Injected) => (
            <TabErrorBoundary>
              {viewOf(props, root)}
            </TabErrorBoundary>
          ),
        ),
      ),
    "compact-cat: sidebar",
  );
}
