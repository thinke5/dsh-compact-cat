import type { ComponentType, ReactNode } from "react";
import { TrajectoryLauncher, type CurrentSession } from "./TrajectoryLauncher.js";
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

/** 宿主右侧栏的导航面（`ctx.sidebarRight`）。 */
export interface SidebarRightFace {
  openTab?(kind: string): void;
}

/** dsh-better-sidebar 的注册面（`ctx.betterSidebar`）；只在装了它的 profile 里存在。 */
export interface BetterSidebarFace {
  registerTab(descriptor: BetterSidebarTab): () => void;
}

interface BetterSidebarTab {
  id: string;
  title: string;
  description?: string;
  order?: number;
  single?: boolean;
  component: (props: {
    scope: { sessionId: string };
    tab: unknown;
    visible?: boolean;
  }) => ReactNode;
}

export interface ClientContext {
  locale: {
    register(namespace: string, dicts: Record<string, Record<string, string>>): Disposable;
  };
  slots: {
    inject(name: string, register: () => Disposable): Disposable;
    /** keyed slot 用 `key`，list slot 用 `id`。 */
    register(
      options: { name: string; key?: string; id?: string; locale?: string },
      component: ComponentType<any>,
    ): Disposable;
  };
  sidebarRightTabs?: {
    register(definition: {
      id: string;
      kind: string;
      title: (address: string) => string;
      priority?: "extension" | "builtin" | "fallback";
      guide?: readonly { id: string; order: number; title: () => string; description?: () => string }[];
    }): Disposable;
  };
  sidebarRight?: SidebarRightFace;
  betterSidebar?: BetterSidebarFace;
  uiSession?: { adapter?: { current?: CurrentSession } };
  effect(callback: () => void | Disposable, label?: string): unknown;
}

export const name = PACKAGE_NAME;
export const inject = ["slots", "locale", "uiSession"];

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

type Dictionary = Record<string, string>;

/** 当前界面语言下的字典。 */
function activeDict(): Dictionary {
  const lang = typeof document === "undefined" ? "zh" : document.documentElement.lang;
  return lang.toLowerCase().startsWith("zh") ? zh : en;
}

function title(): string {
  return activeDict()["tab.title"] ?? TAB_KIND;
}

function description(): string {
  return activeDict()["tab.description"] ?? "";
}

/** 把宿主的会话信息送进组件：优先用 useTabInfo，其次用直接注入的 props。 */
function viewOf(props: Injected, root: ClientContext) {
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

/** 登记 tab 类型。`guide` 是右侧栏导航页里那张入口卡片，缺了它新栏里就没有入口。 */
function registerTabType(ctx: ClientContext): void {
  const tabs = ctx.sidebarRightTabs;
  if (tabs === undefined) return;
  const dispose = tabs.register({
    id: TAB_ID,
    kind: TAB_KIND,
    title: () => title(),
    priority: "extension",
    guide: [{ id: TAB_KIND, order: 60, title, description }],
  });
  ctx.effect(() => dispose, "compact-cat: tab type");
}

/** 装了 dsh-better-sidebar 时，在它的 tab 体系里也注册一个入口。 */
function registerBetterSidebar(ctx: ClientContext): void {
  const better = ctx.betterSidebar;
  if (better === undefined) return;
  const dispose = better.registerTab({
    id: TAB_KIND,
    title: title(),
    description: description(),
    order: 60,
    single: true,
    component: (props) => (
      <TabErrorBoundary>
        <TrajectoryView sessionId={props.scope?.sessionId} visible={props.visible ?? true} />
      </TabErrorBoundary>
    ),
  });
  ctx.effect(() => dispose, "compact-cat: better-sidebar tab");
}

/**
 * 悬浮入口：挂在 frame 级的 `shell.overlay` 里，右下角一个按钮。
 * 右侧栏里有没有入口取决于装了哪个侧栏实现，没法可靠探测，所以这里始终提供，
 * 保证“总有地方能打开压缩轨迹”。
 */
function installLauncher(ctx: ClientContext): void {
  const current = ctx.uiSession?.adapter?.current;
  // 走 webServer 的只读路由需要浏览器会话认证；从入口地址的 token 换一次 cookie。
  void ensureBrowserSession();
  const dispose = ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      { name: "shell.overlay", key: "compact-cat-launcher", locale: NAMESPACE },
      () => <TrajectoryLauncher current={current} />,
    ),
  );
  ctx.effect(() => dispose, "compact-cat: launcher");
}

/**
 * 把入口地址里的 `token` 换成浏览器的认证 cookie（宿主 `/connect` 的约定）。
 * 入口地址被清理掉或已经换过时什么都不做。
 */
async function ensureBrowserSession(): Promise<void> {
  if (typeof location === "undefined") return;
  const url = new URL(location.href);
  const token = url.searchParams.get("token");
  if (token === null || token.length === 0) return;
  try {
    await fetch(`/connect?token=${encodeURIComponent(token)}&interactions=none`, {
      credentials: "same-origin",
      redirect: "manual",
      cache: "no-store",
    });
  } catch {
    // 换 cookie 失败只影响轨迹取数，不影响插件其余部分。
  }
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }), "compact-cat: dictionaries");
  registerTabType(ctx);
  registerBetterSidebar(ctx);
  installLauncher(ctx);
  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.right.pane.tab", () =>
        ctx.slots.register(
          { name: "sidebar.right.pane.tab", key: TAB_ID, locale: NAMESPACE },
          (props: Injected) => (
            <TabErrorBoundary>{viewOf(props, ctx)}</TabErrorBoundary>
          ),
        ),
      ),
    "compact-cat: sidebar",
  );
}
