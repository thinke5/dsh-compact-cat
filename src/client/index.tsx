import type { ComponentType, ReactNode } from "react";
import { TrajectoryPanel } from "./LauncherPanel.js";
import { TabErrorBoundary } from "./TrajectoryView.js";
import { optionalService } from "./services.js";
import { dictFor } from "./i18n.js";
import { en, zh } from "./locales.js";

export const NAMESPACE = "compact-cat";
export const PACKAGE_NAME = "dsh-compact-cat";
/** tab 类型的实现身份，同时也是 `sidebar.right.pane.tab` 里内容注册的键。 */
export const TAB_ID = PACKAGE_NAME;
/**
 * 宿主侧栏入口的 kind（`sidebarRightTabs.register`）。
 *
 * 两条入口路径各自占一个 kind：宿主的 tab 注册表不允许同一个 kind 上有两个
 * `extension`，而 dsh-better-sidebar 会给每个 descriptor 用
 * `kind: descriptor.id` 再注册一个原生 tab，与我们自己的 kind 撞车后会抛
 * `tab kind "…" is already registered`。实现 id 仍然唯一，只有 kind 分开。
 */
export const HOST_TAB_KIND = "dsh-compact-cat::pane";
/** dsh-better-sidebar 入口的 kind；与宿主那条刻意不同，理由是上面那条。 */
export const BETTER_TAB_KIND = "dsh-compact-cat::better";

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
      component: ComponentType<SlotProps>,
    ): Disposable;
  };
  sidebarRightTabs?: {
    register(definition: {
      id: string;
      kind: string;
      title: (address: string) => string;
      priority?: "extension" | "builtin" | "fallback";
      guide?: readonly {
        id: string;
        order: number;
        title: () => string;
        description?: () => string;
      }[];
    }): Disposable;
  };
  sidebarRight?: SidebarRightFace;
  betterSidebar?: BetterSidebarFace;
  /** 等待某个可选服务出现后再执行注册（服务可能比本插件晚提供）。 */
  inject?(services: string[], callback: (scoped: ClientContext) => void | Disposable): Disposable;
  effect(callback: () => void | Disposable, label?: string): unknown;
}

export const name = PACKAGE_NAME;
/**
 * 静态 `inject` 只有 `slots` 与 `locale` 这两项必需能力。
 *
 * 右侧栏 tab 注册表（`sidebarRightTabs`）与 dsh-better-sidebar（`betterSidebar`）
 * 都是**可选**服务：它们可能比本插件晚就绪，也可能根本没装。所以这两个面一律
 * 用 `ctx.inject` 等待、或用 `optionalService`（走 `ctx.get`）读取，绝不直接
 * 访问属性——未声明 inject 的访问器会抛 `cannot get property … without inject`。
 */
export const inject = ["slots", "locale"];

export interface TabInfo {
  /**
   * slot 按会话作用域注入的会话 id（框架级 standard props）。
   *
   * 宿主把 tab 记录与会话分开存放（`store.bySession[sessionId].layout.tabs[tabId]`），
   * `tab` 里**没有** sessionId，所以这里才是主来源；`tab.sessionId` 与
   * `sideSessionId` 只作为其它宿主形态的回退。
   */
  sessionId?: string;
  sideSessionId?: string;
  tab?: {
    sessionId?: string;
    visible?: boolean;
    actions?: { openTab?(kind: string): void };
  };
}

/** 未挂进宿主会话树时，宿主用独立的 props 注入口；两条路径都取了才认。 */
export type Injected = { useTabInfo?: () => TabInfo } & TabInfo;
type Dictionary = Record<string, string>;

/** slot 组件收到的最小 props 接口：宿主只保证会话与 tab 记录这两类字段。 */
export interface SlotProps extends Injected {
  [key: string]: unknown;
}

/**
 * 当前界面语言下的字典。
 *
 * 语言只在调用时取一次：宿主不提供可订阅的语言变化事件，换语言要等下一次注册
 * / 渲染才生效。
 */
function activeDict(): Dictionary {
  const lang = typeof document === "undefined" ? undefined : document.documentElement.lang;
  return dictFor(lang);
}

function title(): string {
  return activeDict()["tab.title"] ?? PACKAGE_NAME;
}

function description(): string {
  return activeDict()["tab.description"] ?? "";
}

/**
 * 会话 id 的解析顺序：slot 直接注入的 standard props 优先，
 * 其次才是 tab 记录与其它宿主形态的回退。
 *
 * `useTabInfo()` 返回的是 tab 记录，宿主把 tab 记录与会话分开存放
 * （`store.bySession[sessionId].layout.tabs[tabId]`），里面没有 sessionId；
 * 早先只读 `info.tab.sessionId`，永远是 undefined，面板静默走空态、一次取数都不发。
 */
export function resolveSessionId(props: Injected, info?: TabInfo): string | undefined {
  return props.sessionId ?? props.tab?.sessionId ?? info?.tab?.sessionId ?? info?.sideSessionId;
}

/** 面板主体：只读直接注入的 props，不调用任何 Hook。 */
function PanelFromProps({ props, root, info }: { props: Injected; root: ClientContext; info?: TabInfo }): ReactNode {
  const sessionId = resolveSessionId(props, info);
  const actions = props.tab?.actions ?? info?.tab?.actions;
  // `sidebarRight` 不在 inject 清单里，读访问器会抛
  // `cannot get property "sidebarRight" without inject`，整个 tab 主体在 slot
  // 里崩掉、正文一片空白，所以只能用 `ctx.get` 取。
  const fallback = optionalService<SidebarRightFace>(root, "sidebarRight");
  const openTab =
    actions?.openTab === undefined
      ? fallback?.openTab === undefined
        ? undefined
        : (): void => fallback.openTab?.(HOST_TAB_KIND)
      : (): void => actions.openTab?.(HOST_TAB_KIND);
  return (
    <TrajectoryPanel
      sessionId={sessionId}
      openTab={openTab}
      visible={info?.tab?.visible ?? props.tab?.visible ?? true}
    />
  );
}

/**
 * 宿主提供了 `useTabInfo` 时的面板主体。
 *
 * Hook 只能无条件调用，所以按「有没有 `useTabInfo`」拆成两个组件：这条路径里
 * `useTabInfo()` 恒定调用一次。宿主若在不同渲染间条件性提供该 prop，
 * 组件类型随之切换，Hook 顺序不会错乱。
 */
function PanelWithTabInfo({
  props,
  root,
}: {
  props: Injected & { useTabInfo: () => TabInfo };
  root: ClientContext;
}): ReactNode {
  const info = props.useTabInfo();
  return <PanelFromProps props={props} root={root} info={info} />;
}

/**
 * 把宿主的会话信息送进组件：优先用 `useTabInfo`，其次用直接注入的 props。
 *
 * 必须套 `TrajectoryPanel`：`.cc-root` 靠 `height:100%` + `flex:1` 撑开列表，
 * 高度全靠父链，只有 `.cc-panel-host` 这一层会把宿主 pane 的高度传下来。
 * 早期这里直接渲染 `TrajectoryView`，少这层的结果是面板打开后一片空白。
 */
function viewOf(props: Injected, root: ClientContext): ReactNode {
  return typeof props.useTabInfo === "function" ? (
    <PanelWithTabInfo props={{ ...props, useTabInfo: props.useTabInfo }} root={root} />
  ) : (
    <PanelFromProps props={props} root={root} />
  );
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

/** 能力面一律用 `unknown` + 局部守卫读取，不做 `as ClientContext & {...}` 双重断言。 */
function hasRegister<T extends object>(
  value: unknown,
  method: keyof T,
): value is T & Record<typeof method, (...args: never[]) => unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>)[method as string] === "function"
  );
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
      const tabs = optionalService<ClientContext["sidebarRightTabs"]>(scoped, "sidebarRightTabs");
      if (tabs === undefined || typeof tabs.register !== "function") return;
      return tabs.register({
        id: TAB_ID,
        kind: HOST_TAB_KIND,
        title: () => title(),
        priority: "extension",
        guide: [{ id: TAB_ID, order: 60, title, description }],
      });
    },
    "compact-cat: tab type",
  );
}

/**
 * 装了 dsh-better-sidebar 时，再在它的 tab 体系里注册一份。
 * 两条入口路径都注册：哪条先就绪不确定（better-sidebar 常比本插件晚出现），
 * 只按“对方是否已就绪”择一，会让入口在时序变化时整条消失。
 *
 * 两条路径必须用**不同**的 kind：better-sidebar 会给每个 descriptor 用
 * `kind: descriptor.id` 再注册一个原生 tab 类型，如果它和我们宿主侧的 kind
 * 相同，第二个 `extension` 会被宿主注册表拒绝（`tab kind "…" is already
 * registered`）。descriptor 的 id 换成 better 专用值，它认领的 kind 也就跟着分开。
 */
function registerBetterSidebar(ctx: ClientContext): void {
  withService(
    ctx,
    ["betterSidebar"],
    (scoped) => {
      const better = optionalService<BetterSidebarFace>(scoped, "betterSidebar");
      if (!hasRegister<BetterSidebarFace>(better, "registerTab")) return;
      return better.registerTab({
        id: BETTER_TAB_KIND,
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
          (props: SlotProps) => <TabErrorBoundary>{viewOf(props, ctx)}</TabErrorBoundary>,
        ),
      ),
    "compact-cat: sidebar",
  );
}
