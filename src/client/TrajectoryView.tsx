/**
 * 压缩轨迹侧栏视图。
 * 只读：轮询 host 的只读路由拿到上下文树，展开某一行时才按 seq 取原文。
 * 原文一律按文本渲染（pre / 纯文本节点），不当作 HTML。
 */
import { Component, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import type { ContextItem, DetailView, TrajectorySnapshot } from "../trajectory/types.js";
import { fetchDetail, fetchSnapshot } from "./api.js";
import { DOCK_DEFAULT, Icon, SplitHandle } from "./chrome.js";
import { detailHead } from "./detail-label.js";
import { defaultOpenTurns, reconcileOpenTurns } from "./turn-state.js";
import { LoadEarlier, TurnBlock, formatTokens } from "./turns.js";
import { en, zh, type LocaleKey } from "./locales.js";
// 样式是独立 CSS 文件，`?inline` 取回原文；`vp pack` 不认 `?raw`，用途等价。
import styles from "./styles.css?inline";

/** 侧栏会话上下文：宿主通过 slot 注入；没有时面板提示未选中会话。 */
export interface SidebarTabInfo {
  sessionId?: string;
}

export interface ViewProps {
  /** 当前侧栏会话；undefined 表示面板还没挂到任何会话。 */
  sessionId?: string;
  /** 侧栏收起时用它把本页重新打开（宿主 sidebarRight.openTab）。 */
  openTab?: () => void;
  /** 面板不可见时暂停轮询。 */
  visible?: boolean;
}

type Translator = (key: LocaleKey) => string;

/** 每次翻页追加的轮数。 */
const PAGE = 20;
/** 默认展开的轮数：只有最新一轮展开，前面几轮仍逐条列出，但各自收起。 */
const DEFAULT_OPEN_TURNS = 1;

/** 界面语言跟随宿主 <html lang>；未匹配到中文时用英文。 */
function translator(): Translator {
  const lang = typeof document === "undefined" ? "zh" : document.documentElement.lang;
  const dict = lang.toLowerCase().startsWith("zh") ? zh : en;
  return (key) => (dict as Record<string, string>)[key] ?? key;
}

/** 条长上限（px）。 */
const BAR_MAX = 52;

/** 条长按对数刻度：一条 10k 的结和一条 10 的注入在同一屏上都看得见。 */
function barWidth(tokens: number, max: number): number {
  if (tokens <= 0) return 1;
  const scaled = Math.log10(tokens + 1) / Math.log10(Math.max(max, 10) + 1);
  return Math.max(2, Math.round(scaled * BAR_MAX));
}

/**
 * 条目配色由 CSS 按 `data-tint` 给出（`--cc-color`），不在组件里解析颜色：
 * 内联 `background: var(...)` 一旦变量缺失，圆点和色条会整条消失且没有报错。
 * 不复用 `data-tone`：那是徽标（已压缩 / 报错）自己的属性。
 */
type Tint = "user" | "inject" | "assistant" | "call" | "sub";

function tintOf(item: ContextItem): Tint {
  if (item.kind === "call" || item.kind === "sub" || item.kind === "inject" || item.kind === "user")
    return item.kind;
  return "assistant";
}

function badgeLabel(item: ContextItem, t: Translator): string[] {
  if (item.children.length > 0) return [`${item.children.length} ${t("badge.children")}`];
  if (item.ref.seq >= 0) return [];
  return [];
}

/**
 * 行首 tag 的文本：注入类显示注入名（agent-instructions 等），
 * 工具调用与子调用显示工具名（bash / read …）。没有就不显示。
 */
function tagText(item: ContextItem): string | undefined {
  if (item.kind === "inject" || item.kind === "call" || item.kind === "sub") return item.tool;
  return undefined;
}

/** 可见性、报错、子调用数的徽标。 */
function Badges({ item, t }: { item: ContextItem; t: Translator }) {
  const badges = badgeLabel(item, t);
  return (
    <>
      {!item.visible ? (
        <span className="cc-badge" data-tone="muted">
          {t("badge.hidden")}
        </span>
      ) : null}
      {item.isError ? (
        <span className="cc-badge" data-tone="warn">
          {t("badge.error")}
        </span>
      ) : null}
      {badges.map((text) => (
        <span key={text} className="cc-badge">
          {text}
        </span>
      ))}
    </>
  );
}

interface RowProps {
  item: ContextItem;
  depth: number;
  max: number;
  selected: boolean;
  expanded: boolean;
  onToggle: (id: string) => void;
  onSelect: (item: ContextItem) => void;
  t: Translator;
}

function Row({ item, depth, max, selected, expanded, onToggle, onSelect, t }: RowProps) {
  const collapsible = item.children.length > 0;
  const tokens = item.tokens.input + item.tokens.output + (item.resultTokens ?? 0);
  return (
    <div
      className="cc-row"
      data-kind={item.kind}
      data-depth={depth}
      data-selected={selected ? "true" : "false"}
      data-hidden={item.visible ? "false" : "true"}
      data-idle={item.toolCallOnly === true ? "true" : undefined}
      data-tint={tintOf(item)}
      role="row"
      tabIndex={0}
      onClick={() => onSelect(item)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(item);
        }
      }}
    >
      <div className="cc-main">
        <span
          className="cc-caret"
          onClick={(event) => {
            if (collapsible) {
              event.stopPropagation();
              onToggle(item.id);
            }
          }}
        >
          {collapsible ? (expanded ? "▾" : "▸") : ""}
        </span>
        <span className="cc-dot" />
        {tagText(item) !== undefined ? <span className="cc-tag">{tagText(item)}</span> : null}
        <span className="cc-label" title={item.label}>
          {item.label}
        </span>
        <Badges item={item} t={t} />
      </div>
      <div className="cc-barwrap" title={`${tokens} tok`}>
        <span className="cc-barvis" style={{ width: `${barWidth(tokens, max)}px` }} />
        <span className="cc-num">{formatTokens(tokens)}</span>
      </div>
    </div>
  );
}

interface ItemProps {
  item: ContextItem;
  depth: number;
  t: Translator;
  expandedIds: ReadonlySet<string>;
  selectedId: string | undefined;
  max: number;
  onToggle: (id: string) => void;
  onSelect: (item: ContextItem) => void;
}

function TurnItem({ item, depth, t, expandedIds, selectedId, max, onToggle, onSelect }: ItemProps) {
  const expanded = expandedIds.has(item.id);
  return (
    <>
      <Row
        item={item}
        depth={depth}
        max={max}
        selected={selectedId === item.id}
        expanded={expanded}
        onToggle={onToggle}
        onSelect={onSelect}
        t={t}
      />
      {expanded
        ? item.children.map((child) => (
            <Row
              key={child.id}
              item={child}
              depth={depth + 1}
              max={max}
              selected={selectedId === child.id}
              expanded={false}
              onToggle={onToggle}
              onSelect={onSelect}
              t={t}
            />
          ))
        : null}
    </>
  );
}

function Stats({ snapshot, t }: { snapshot: TrajectorySnapshot; t: Translator }) {
  const rows: [string, string][] = [
    [String(snapshot.stats.calls), t("stats.calls")],
    [String(snapshot.turnCount), t("stats.turns")],
    [String(snapshot.stats.items), t("stats.items")],
    [formatTokens(snapshot.stats.totalTokens), t("stats.tokens")],
    [String(snapshot.compactions), t("stats.compactions")],
    [`${snapshot.defer.count} · ${formatTokens(snapshot.defer.tokens)}`, t("stats.defer")],
  ];
  return (
    <div className="cc-stats">
      {rows.map(([value, label]) => (
        <div key={label} className="cc-stat">
          <b>{value}</b>
          <span>{label}</span>
        </div>
      ))}
    </div>
  );
}

/** 详情面板：参数、原始 JSON、结果都是按文本渲染的纯文本。 */
function DetailBody({
  detail,
  t,
  item,
}: {
  detail: DetailView;
  t: Translator;
  item?: ContextItem;
}) {
  const [tab, setTab] = useState("detail");
  const tabs: [string, LocaleKey][] = [
    ["detail", "detail.tab.detail"],
    ["args", "detail.tab.args"],
    ["raw", "detail.tab.raw"],
    ["result", "detail.tab.result"],
  ];
  return (
    <>
      <div className="cc-tabs">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            type="button"
            className="cc-tab"
            data-on={tab === key ? "true" : "false"}
            onClick={() => setTab(key)}
          >
            {t(label)}
          </button>
        ))}
      </div>
      {tab === "detail" ? (
        <dl className="cc-kv">
          <dt>{t("detail.seq")}</dt>
          <dd>{detail.label}</dd>
          <dt>{t("detail.decision")}</dt>
          <dd>
            {item?.policy === undefined
              ? t("detail.noDecision")
              : `${item.policy.policy} · ${item.policy.decision.action} · ${item.policy.decision.reason}`}
          </dd>
          <dt>{t("detail.tokens")}</dt>
          <dd>{`${detail.tokens.input + detail.tokens.output}`}</dd>
        </dl>
      ) : null}
      {tab === "args" ? (
        <pre className="cc-pre">{detail.arguments ?? t("detail.noArgs")}</pre>
      ) : null}
      {tab === "raw" ? <pre className="cc-pre">{detail.raw ?? ""}</pre> : null}
      {tab === "result" ? (
        <>
          {detail.shadowed !== undefined ? (
            <div className="cc-note">{t("detail.shadowed")}</div>
          ) : null}
          <ResultPair detail={detail} t={t} />
        </>
      ) : null}
    </>
  );
}

/**
 * 结果的两栏，与工具轨迹的“原始结果 / 渲染结果”一致，只是顺序相反：
 * 渲染结果（模型实际读到的纯文本）在前，原始结果（进入上下文前的结构）在后。
 * 两者都按文本渲染，绝不当作 HTML。
 */
function ResultPair({ detail, t }: { detail: DetailView; t: Translator }) {
  const rendered = detail.result;
  const raw = detail.resultRaw;
  const hasRendered = rendered !== undefined && rendered.length > 0;
  const hasRaw = raw !== undefined && raw.length > 0;
  if (!hasRendered && !hasRaw) return <pre className="cc-pre">{t("detail.noResult")}</pre>;
  return (
    <div className="cc-pairs">
      <section className="cc-pair" data-part="rendered">
        <div className="cc-pairhead">{t("detail.rendered")}</div>
        {hasRendered ? (
          <pre className="cc-pre">{rendered}</pre>
        ) : (
          <div className="cc-note">{t("detail.noRender")}</div>
        )}
      </section>
      <section className="cc-pair" data-part="raw">
        <div className="cc-pairhead">{t("detail.rawResult")}</div>
        {hasRaw ? (
          <pre className="cc-pre">{raw}</pre>
        ) : (
          <div className="cc-note">{t("detail.noRawResult")}</div>
        )}
      </section>
    </div>
  );
}

/** 详情区：高度由外面的分隔线决定，内部撑满滚动。 */
function DetailDock({
  sessionId,
  item,
  t,
  onClose,
}: {
  sessionId: string;
  item: ContextItem;
  t: Translator;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<DetailView | undefined>();
  const [failed, setFailed] = useState(false);
  const seq = item.ref.seq;
  const sub = item.ref.subCallId;
  useEffect(() => {
    setDetail(undefined);
    setFailed(false);
    if (seq === undefined) return;
    const controller = new AbortController();
    fetchDetail((input, init) => fetch(input, init), sessionId, seq, sub, controller.signal)
      .then((value) => setDetail(value))
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [sessionId, seq, sub]);
  return (
    <div className="cc-dock">
      <section className="cc-detail" aria-label={t("detail.title")}>
        <div className="cc-bar cc-dockbar">
          <span className="cc-sub cc-dockhead" title={item.label}>
            {detailHead(item.label, t("detail.title"))}
          </span>
          <button
            type="button"
            className="cc-iconbtn cc-dockclose"
            aria-label={t("detail.close")}
            title={t("detail.close")}
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </div>
        {failed ? (
          <div className="cc-error">{t("detail.failed")}</div>
        ) : detail === undefined ? (
          <div className="cc-empty">{t("detail.loading")}</div>
        ) : (
          <DetailBody detail={detail} t={t} item={item} />
        )}
      </section>
    </div>
  );
}

/**
 * 取数：轮询宿主只读路由。
 *
 * `turns` 是本面板“再加几轮”的偏移量，0 表示走宿主配置的默认窗口。
 */
function useTrajectory(sessionId: string | undefined, visible: boolean) {
  const [snapshot, setSnapshot] = useState<TrajectorySnapshot | undefined>();
  // 保存失败原因（状态码或网络错误），面板据此给出可读的诊断。
  const [error, setError] = useState<string | undefined>();
  const [turns, setTurns] = useState(0);
  const reload = useRef(0);
  useEffect(() => {
    if (sessionId === undefined) {
      setSnapshot(undefined);
      return;
    }
    // 侧栏收起或 tab 不可见时不轮询，重新可见时立即补一次。
    if (!visible) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      try {
        const next = await fetchSnapshot(
          (input, init) => fetch(input, init),
          sessionId,
          turns === 0 ? 0 : PAGE + turns,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setSnapshot(next);
        setError(undefined);
      } catch (reason) {
        if (!controller.signal.aborted) setError((reason as Error)?.message ?? "unknown");
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void tick(), 2000);
      }
    };
    void tick();
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [sessionId, turns, visible, reload.current]);
  return { snapshot, error, turns, setTurns, reload: () => (reload.current += 1) };
}

/** 一直拿不到数据时提示用户：通常是浏览器没拿到宿主的认证 cookie。 */
function SlowNotice({ t }: { t: Translator }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 8000);
    return () => clearTimeout(timer);
  }, []);
  return slow ? <div className="cc-note">{t("state.errorHint")}</div> : null;
}

/** 侧栏 tab 的根组件。 */
type BoundaryProps = { children?: ReactNode };
type BoundaryState = { failed: boolean };

/**
 * 错误边界必须继承 `React.Component`。宿主把插件客户端包当按需工厂执行，
 * 工厂体会在 `React` 绑定初始化之前运行，类继承表达式那一刻求值就会抛
 * “Class extends value undefined”，整个客户端包因此不注册。所以这里把
 * `extends` 包进一个函数，首次渲染时才求值。
 */
function createBoundary(): ComponentType<BoundaryProps> {
  const Base = Component;
  return class Boundary extends Base<BoundaryProps, BoundaryState> {
    constructor(props: BoundaryProps) {
      super(props);
      this.state = { failed: false };
    }

    static getDerivedStateFromError(): BoundaryState {
      return { failed: true };
    }

    override render(): ReactNode {
      return this.state.failed ? (
        <div className="cc-empty">{en["state.error"]}</div>
      ) : (
        this.props.children
      );
    }
  };
}

let boundary: ComponentType<BoundaryProps> | undefined;

/** 单例边界：模块加载时不执行 `extends`，首次渲染才构造。 */
export function TabErrorBoundary(props: BoundaryProps): ReactNode {
  boundary ??= createBoundary();
  const Boundary = boundary as ComponentType<BoundaryProps>;
  return <Boundary {...props} />;
}

export function TrajectoryView({ sessionId, openTab, visible = true }: ViewProps) {
  const t = useMemo(translator, []);
  // 轮数 0 表示宿主配置的默认窗口；翻页在 useTrajectory 里换算成追加量。
  const { snapshot, error, setTurns, reload } = useTrajectory(sessionId, visible);
  // 展开的轮次集合：在里面就展开。默认只有最新一轮，见下面的对账 effect。
  const [openTurns, setOpenTurns] = useState<ReadonlySet<number>>(new Set());
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ContextItem | undefined>();
  const [dock, setDock] = useState(DOCK_DEFAULT);
  const dialog = useRef<HTMLDialogElement | null>(null);
  const [dialogDetail, setDialogDetail] = useState<DetailView | undefined>();
  useEffect(() => {
    setDialogDetail(undefined);
    if (selected === undefined || sessionId === undefined) return;
    const controller = new AbortController();
    fetchDetail(
      (input, init) => fetch(input, init),
      sessionId,
      selected.ref.seq,
      selected.ref.subCallId,
      controller.signal,
    )
      .then((value) => setDialogDetail(value))
      .catch(() => undefined);
    return () => controller.abort();
  }, [selected, sessionId]);

  const loaded = useMemo(() => snapshot?.turns ?? [], [snapshot]);
  const allItems = useMemo(() => {
    const items: ContextItem[] = [];
    for (const turn of loaded) {
      for (const item of turn.items) {
        items.push(item, ...item.children);
      }
    }
    return items;
  }, [loaded]);
  const max = useMemo(
    () => Math.max(10, ...allItems.map((item) => item.tokens.input + (item.resultTokens ?? 0))),
    [allItems],
  );

  // 默认展开最新的 DEFAULT_OPEN_TURNS 轮；对账规则见 `turn-state.ts`。
  // 快照到达后按“新轮次用默认规则、已见轮次保留用户选择”算一次完整结果再写入，
  // 不在 updater 里边读边改 ref：updater 可能在渲染阶段才求值，读到的会是已经更新过的 ref。
  const seen = useRef<ReadonlySet<number>>(new Set());
  const seenKey = useRef("");
  const openTurnsRef = useRef<ReadonlySet<number>>(openTurns);
  openTurnsRef.current = openTurns;
  useEffect(() => {
    const turns = loaded.map((turn) => turn.turn);
    if (turns.length === 0) return;
    const key = turns.join(",");
    // 同一批轮次只对账一次：effect 重跑（严格模式）时不能再把用户的选择冲掉。
    if (key === seenKey.current) return;
    const next = reconcileOpenTurns(turns, seen.current, openTurnsRef.current, DEFAULT_OPEN_TURNS);
    seen.current = new Set(turns);
    seenKey.current = key;
    setOpenTurns(next);
  }, [loaded]);

  const toggleTurn = useCallback((turn: number) => {
    setOpenTurns((current) => {
      const next = new Set(current);
      if (next.has(turn)) next.delete(turn);
      else next.add(turn);
      return next;
    });
  }, []);
  const toggle = useCallback((id: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const select = useCallback((item: ContextItem) => setSelected(item), []);

  if (sessionId === undefined) {
    return (
      <div className="cc-root" data-density="compact">
        <style>{styles}</style>
        <div className="cc-empty">
          <div>{t("empty.hint")}</div>
          {openTab !== undefined ? (
            <button type="button" className="cc-btn" onClick={openTab}>
              {t("tab.title")}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const expandAll = (): void => {
    // 展开放开所有轮次与父调用。
    setOpenTurns(new Set(loaded.map((turn) => turn.turn)));
    setExpandedIds(
      new Set(allItems.filter((item) => item.children.length > 0).map((item) => item.id)),
    );
  };
  const collapseAll = (): void => {
    // 折叠把每一轮都收起，只留轮次行。
    setExpandedIds(new Set());
    setOpenTurns(new Set());
  };
  // 最新一轮也收起时，顶栏按钮就是“展开”。
  const allCollapsed = [
    ...defaultOpenTurns(
      loaded.map((turn) => turn.turn),
      DEFAULT_OPEN_TURNS,
    ),
  ].every((turn) => !openTurns.has(turn));
  const renderItem = (item: ContextItem, depth: number): ReactNode => (
    <TurnItem
      key={item.id}
      item={item}
      depth={depth}
      t={t}
      expandedIds={expandedIds}
      selectedId={selected?.id}
      max={max}
      onToggle={toggle}
      onSelect={select}
    />
  );
  return (
    <div className="cc-root" data-density="compact">
      <style>{styles}</style>
      {snapshot !== undefined ? <Stats snapshot={snapshot} t={t} /> : null}
      <div className="cc-tool">
        {/* 折叠按钮是列表卡片的顶栏，不是独立浮块：与首行轮次同宽、同底色，图标靠左。 */}
        <div className="cc-list" role="table" aria-label={t("tab.title")}>
          <div className="cc-cardbar">
            <button
              type="button"
              className="cc-fold"
              data-state={allCollapsed ? "collapsed" : "expanded"}
              aria-pressed={allCollapsed ? "false" : "true"}
              aria-label={allCollapsed ? t("toolbar.expand") : t("toolbar.collapse")}
              title={allCollapsed ? t("toolbar.expand") : t("toolbar.collapse")}
              onClick={allCollapsed ? expandAll : collapseAll}
            >
              <Icon name={allCollapsed ? "collapse" : "expand"} size={17} />
            </button>
          </div>
          {error !== undefined && snapshot === undefined ? (
            <div className="cc-empty">
              <div className="cc-error">{`${t("state.error")} · ${error}`}</div>
              <div className="cc-note">{t("state.errorHint")}</div>
              <button type="button" className="cc-btn" onClick={reload}>
                {t("state.retry")}
              </button>
            </div>
          ) : snapshot === undefined ? (
            <div className="cc-empty">
              <div>{t("state.loading")}</div>
              <SlowNotice t={t} />
            </div>
          ) : loaded.length === 0 ? (
            <div className="cc-empty">
              <b>{t("empty.title")}</b>
              <div>{t("empty.hint")}</div>
            </div>
          ) : (
            <>
              {snapshot.earlierTurns > 0 ? (
                <LoadEarlier
                  label={`${t("load.older")} · ${t("load.more")} ${PAGE} ${t("load.turns")}`}
                  onClick={() => setTurns((value) => value + PAGE)}
                />
              ) : null}
              {loaded.map((turn) => (
                <TurnBlock
                  key={turn.turn}
                  turn={turn}
                  t={t}
                  // 默认只展开最新一轮；前面几轮逐条列出，但收起。
                  collapsed={!openTurns.has(turn.turn)}
                  expandedIds={expandedIds}
                  selectedId={selected?.id}
                  max={max}
                  renderItem={renderItem}
                  onToggleTurn={toggleTurn}
                />
              ))}
            </>
          )}
        </div>
        {selected === undefined ? null : (
          <>
            <SplitHandle height={dock} onResize={setDock} label={t("split.resize")} />
            <div className="cc-dockslot" style={{ height: dock }}>
              <DetailDock
                sessionId={sessionId}
                item={selected}
                t={t}
                onClose={() => setSelected(undefined)}
              />
            </div>
          </>
        )}
      </div>
      <dialog
        ref={dialog}
        className="cc-dialog"
        onClick={(event) => {
          if (event.target === dialog.current) dialog.current?.close();
        }}
      >
        <div className="cc-dialoghead">
          <span className="cc-title">{t("detail.title")}</span>
          <button type="button" className="cc-btn" onClick={() => dialog.current?.close()}>
            {t("dialog.close")}
          </button>
        </div>
        <div className="cc-dialogbody">
          {selected !== undefined && dialogDetail !== undefined ? (
            <DetailBody detail={dialogDetail} t={t} item={selected} />
          ) : (
            <div className="cc-empty">{t("detail.loading")}</div>
          )}
        </div>
      </dialog>
    </div>
  );
}

export type { ComponentType };
