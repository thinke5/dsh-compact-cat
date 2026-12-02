import type { ComponentType, ReactNode } from "react";
import { TrajectoryPanel } from "./LauncherPanel.js";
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
    /** keyed slot 用 `key`，list slot 用 `id`；list 还可以带 `label`/`order`/`inject`。 */
    register(
      options: {
        name: string;
        key?: string;
        id?: string;
        locale?: string;
        order?: number;
        label?: () => string;
      },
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
  /** 等待某个可选服务出现后再执行注册（服务可能比本插件晚提供）。 */
  inject?(services: string[], callback: (scoped: ClientContext) => void | Disposable): Disposable;
  effect(callback: () => void | Disposable, label?: string): unknown;
}

export const name = PACKAGE_NAME;
/** 右侧栏与右侧栏 tab 注册表是必需能力；更早出现的会话服务不再需要。 */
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

/** 等待某个可选服务就绪后再注册；没有 `ctx.inject` 时退化为立即尝试。 */
function withService(
  ctx: ClientContext,
  services: string[],
  register: (scoped: ClientContext) => void | Disposable,
  label: string,
): void {
  if (typeof ctx.inject === "function") {
    ctx.effect(() => ctx.inject?.(services, register), label);
    return;
  }
  const dispose = register(ctx);
  ctx.effect(() => dispose, label);
}

/**
 * 登记右侧栏 tab 类型。`guide` 是右侧栏导航页的入口卡片，缺了它新栏里就没有入口。
 * 注册表是服务，可能比本插件晚出现，所以用 `ctx.inject` 等它就绪（dsh-context 的做法）。
 */
function registerTabType(ctx: ClientContext): void {
  withService(
    ctx,
    ["sidebarRightTabs"],
    (scoped) => {
      // better-sidebar 会从 guide 里认出这张卡片并自己再注册一次同 kind，见上方说明。
      if (hasBetterSidebar(scoped)) return;
      const tabs = (scoped as ClientContext & { sidebarRightTabs?: ClientContext["sidebarRightTabs"] }).sidebarRightTabs;
      if (tabs === undefined || typeof tabs.register !== "function") return;
      return tabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        title: () => title(),
        priority: "extension",
        guide: [{ id: TAB_KIND, order: 60, title, description }],
      });
    },
    "compact-cat: tab type",
  );
}

/**
 * 右侧栏 tab 类型只能有一个持有者：dsh-better-sidebar 会把 guide 里
 * `providerId = dsh-better-sidebar:<x>`、`entryId = <x>` 的卡片当成自己的 descriptor，
 * 再用 kind `<x>` 注册一次原生 tab。我们再注册宿主的 tab 类型，宿主就会报
 * “tab kind 已注册”。所以有 better-sidebar 时只走它的 registerTab。
 */
/** 当前上下文里有没有 dsh-better-sidebar。 */
function hasBetterSidebar(ctx: ClientContext): boolean {
  const face = (ctx as ClientContext & { betterSidebar?: BetterSidebarFace }).betterSidebar;
  return face !== undefined && typeof face.registerTab === "function";
}

/** 装了 dsh-better-sidebar 时，在它的 tab 体系里注册入口（这是唯一的右侧栏入口）。 */
function registerBetterSidebar(ctx: ClientContext): void {
  withService(
    ctx,
    ["betterSidebar"],
    (scoped) => {
      const better = (scoped as ClientContext & { betterSidebar?: BetterSidebarFace }).betterSidebar;
      if (better === undefined || typeof better.registerTab !== "function") return;
      return better.registerTab({
        id: TAB_KIND,
        title: title(),
        description: description(),
        order: 60,
        single: true,
        component: (props) => (
          <TrajectoryPanel sessionId={props.scope?.sessionId} visible={props.visible ?? true} />
        ),
      });
    },
    "compact-cat: better-sidebar tab",
  );
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }), "compact-cat: dictionaries");
  registerTabType(ctx);
  registerBetterSidebar(ctx);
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
