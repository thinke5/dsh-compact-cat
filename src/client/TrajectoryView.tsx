/**
 * 压缩轨迹侧栏视图。
 * 只读：轮询 host 的只读路由拿到上下文树，展开某一行时才按 seq 取原文。
 * 原文一律按文本渲染（pre / 纯文本节点），不当作 HTML。
 */
import { Component, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import type { ContextItem, DetailView, TrajectorySnapshot, TurnNode } from "../trajectory/types.js";
import { fetchDetail, fetchSnapshot } from "./api.js";
import { en, zh, type LocaleKey } from "./locales.js";
import { styles } from "./styles.js";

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

/** 界面语言跟随宿主 <html lang>；未匹配到中文时用英文。 */
function translator(): Translator {
  const lang = typeof document === "undefined" ? "zh" : document.documentElement.lang;
  const dict = lang.toLowerCase().startsWith("zh") ? zh : en;
  return (key) => (dict as Record<string, string>)[key] ?? key;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}m`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

/** 条长按对数刻度：一条 10k 的结和一条 10 的注入在同一屏上都看得见。 */
function barWidth(tokens: number, max: number): number {
  if (tokens <= 0) return 1;
  const scaled = Math.log10(tokens + 1) / Math.log10(Math.max(max, 10) + 1);
  return Math.max(2, Math.round(scaled * 52));
}

function colorOf(item: ContextItem): string {
  if (item.kind === "call") return "var(--cc-color-call)";
  if (item.kind === "sub") return "var(--cc-color-sub)";
  if (item.kind === "inject") return "var(--cc-color-inject)";
  if (item.kind === "user") return "var(--cc-color-user)";
  return "var(--cc-color-assistant)";
}

function badgeLabel(item: ContextItem, t: Translator): string[] {
  if (item.children.length > 0) return [`${item.children.length} ${t("badge.children")}`];
  if (item.ref.seq >= 0) return [];
  return [];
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
        <span className="cc-dot" style={{ background: colorOf(item) }} />
        {item.kind === "inject" && item.tool !== undefined ? <span className="cc-badge">{item.tool}</span> : null}
        <span className="cc-label" title={item.label}>
          {item.label}
        </span>
        <Badges item={item} t={t} />
      </div>
      <div className="cc-barwrap" title={`${tokens} tok`}>
        <span className="cc-barvis" style={{ width: `${barWidth(tokens, max)}px`, background: colorOf(item) }} />
        <span className="cc-num">{formatTokens(tokens)}</span>
      </div>
    </div>
  );
}

interface TurnProps {
  turn: TurnNode;
  t: Translator;
  collapsed: boolean;
  expandedIds: ReadonlySet<string>;
  selectedId: string | undefined;
  max: number;
  onToggleTurn: (turn: number) => void;
  onToggle: (id: string) => void;
  onSelect: (item: ContextItem) => void;
}

function TurnBlock({ turn, t, collapsed, expandedIds, selectedId, max, onToggleTurn, onToggle, onSelect }: TurnProps) {
  const note = turn.note.length > 0 ? turn.note : "";
  return (
    <>
      <div
        className="cc-row"
        data-kind="turn"
        onClick={() => onToggleTurn(turn.turn)}
        role="row"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "Enter") onToggleTurn(turn.turn);
        }}
      >
        <div className="cc-main">
          <span className="cc-caret">{collapsed ? "▸" : "▾"}</span>
          <span className="cc-label" title={note}>
            {`${t("turn.note")} ${turn.turn} · ${note}`}
          </span>
        </div>
        <div className="cc-barwrap">
          <span className="cc-num">{formatTokens(turn.closeTokens)}</span>
        </div>
      </div>
      {collapsed ? null : (
        <>
          <div className="cc-row" data-kind="carry" data-depth="1">
            <div className="cc-main">
              <span className="cc-caret" />
              <span className="cc-label">
                {`${t("carry.label")} ${formatTokens(turn.openTokens)} · ${t("carry.note")}`}
              </span>
            </div>
            <div className="cc-barwrap">
              <span className="cc-num">{formatTokens(turn.openTokens)}</span>
            </div>
          </div>
          {turn.items.map((item) => (
            <TurnItem
              key={item.id}
              item={item}
              depth={1}
              t={t}
              expandedIds={expandedIds}
              selectedId={selectedId}
              max={max}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </>
      )}
    </>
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
function DetailBody({ detail, t, item }: { detail: DetailView; t: Translator; item?: ContextItem }) {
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
          <button key={key} type="button" className="cc-tab" data-on={tab === key ? "true" : "false"} onClick={() => setTab(key)}>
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
          {detail.shadowed !== undefined ? <div className="cc-note">{t("detail.shadowed")}</div> : null}
          <pre className="cc-pre">{detail.shadowed ?? detail.result ?? t("detail.noResult")}</pre>
        </>
      ) : null}
    </>
  );
}

/** 详情区：未选中时提示点击，选中后按需拉原文。 */
function DetailDock({
  sessionId,
  item,
  t,
  expanded,
  onClose,
}: {
  sessionId: string;
  item: ContextItem | undefined;
  t: Translator;
  expanded: boolean;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<DetailView | undefined>();
  const [failed, setFailed] = useState(false);
  const seq = item?.ref.seq;
  const sub = item?.ref.subCallId;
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
  }, [sessionId, seq, sub, expanded]);
  return (
    <div className="cc-dock" data-open={expanded ? "true" : "false"}>
      <section className="cc-detail" aria-label={t("detail.title")}>
        <div className="cc-bar">
          <span className="cc-sub">{item?.label ?? t("detail.none")}</span>
          <button type="button" className="cc-btn" onClick={onClose}>
            {t("detail.close")}
          </button>
        </div>
        {item === undefined ? (
          <div className="cc-empty">{t("detail.none")}</div>
        ) : failed ? (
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

function useTrajectory(sessionId: string | undefined, loadTurns: number, visible: boolean) {
  const [snapshot, setSnapshot] = useState<TrajectorySnapshot | undefined>();
  // 保存失败原因（状态码或网络错误），面板据此给出可读的诊断。
  const [error, setError] = useState<string | undefined>();
  const [turns, setTurns] = useState(loadTurns);
  const reload = useRef(0);
  useEffect(() => setTurns(loadTurns), [loadTurns]);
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
        const next = await fetchSnapshot((input, init) => fetch(input, init), sessionId, turns, controller.signal);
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
      return this.state.failed ? <div className="cc-empty">{en["state.error"]}</div> : this.props.children;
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
  // 首屏轮数由 host 配置决定：第一次拿到快照后按它请求同样的窗口。
  const { snapshot, error, setTurns, reload } = useTrajectory(sessionId, 20, visible);
  const [collapsedTurns, setCollapsedTurns] = useState<ReadonlySet<number>>(new Set());
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ContextItem | undefined>();
  const [dense, setDense] = useState(true);
  const dialog = useRef<HTMLDialogElement | null>(null);
  const [dialogDetail, setDialogDetail] = useState<DetailView | undefined>();
  useEffect(() => {
    setDialogDetail(undefined);
    if (selected === undefined || sessionId === undefined) return;
    const controller = new AbortController();
    fetchDetail((input, init) => fetch(input, init), sessionId, selected.ref.seq, selected.ref.subCallId, controller.signal)
      .then((value) => setDialogDetail(value))
      .catch(() => undefined);
    return () => controller.abort();
  }, [selected, sessionId]);

  const allItems = useMemo(() => {
    const items: ContextItem[] = [];
    for (const turn of snapshot?.turns ?? []) {
      for (const item of turn.items) {
        items.push(item, ...item.children);
      }
    }
    return items;
  }, [snapshot]);
  const max = useMemo(
    () => Math.max(10, ...allItems.map((item) => item.tokens.input + (item.resultTokens ?? 0))),
    [allItems],
  );

  const toggleTurn = useCallback((turn: number) => {
    setCollapsedTurns((current) => {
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
      <div className="cc-root" data-density={dense ? "compact" : "comfort"}>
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

  const loaded = snapshot?.turns ?? [];
  return (
    <div className="cc-root" data-density={dense ? "compact" : "comfort"}>
      <style>{styles}</style>
      <div className="cc-bar">
        <span className="cc-title">{t("header.title")}</span>
        {snapshot !== undefined ? (
          <span className="cc-sub" title={snapshot.measurement}>
            {snapshot.session.model ?? ""}
            {snapshot.session.contextWindow !== undefined
              ? ` · ${t("session.window")} ${formatTokens(snapshot.session.contextWindow)}`
              : ""}
          </span>
        ) : null}
        <button
          type="button"
          className="cc-btn"
          onClick={() => {
            if (loaded.length === 0) return;
            // 展开只放开父调用；折叠同时收起父调用与所有轮次。
            setCollapsedTurns(new Set());
            setExpandedIds(new Set(allItems.filter((item) => item.children.length > 0).map((item) => item.id)));
          }}
        >
          {t("toolbar.expand")}
        </button>
        <button
          type="button"
          className="cc-btn"
          onClick={() => {
            setExpandedIds(new Set());
            setCollapsedTurns(new Set(loaded.map((turn) => turn.turn)));
          }}
        >
          {t("toolbar.collapse")}
        </button>
        <button
          type="button"
          className="cc-btn"
          aria-pressed={dense ? "true" : "false"}
          onClick={() => setDense((value) => !value)}
          title={dense ? t("toolbar.comfort") : t("toolbar.density")}
        >
          {dense ? t("toolbar.density") : t("toolbar.comfort")}
        </button>
      </div>
      {snapshot !== undefined ? <Stats snapshot={snapshot} t={t} /> : null}
      <div className="cc-tool">
        <div className="cc-list" role="table" aria-label={t("header.title")}>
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
              <button
                type="button"
                className="cc-loadmore"
                disabled={snapshot.earlierTurns === 0}
                onClick={() => setTurns((value) => value + 20)}
              >
                {snapshot.earlierTurns === 0 ? t("load.done") : `${t("load.older")} · ${t("load.more")} 20 ${t("load.turns")}`}
              </button>
              {loaded.map((turn) => (
                <TurnBlock
                  key={turn.turn}
                  turn={turn}
                  t={t}
                  collapsed={collapsedTurns.has(turn.turn)}
                  expandedIds={expandedIds}
                  selectedId={selected?.id}
                  max={max}
                  onToggleTurn={toggleTurn}
                  onToggle={toggle}
                  onSelect={select}
                />
              ))}
            </>
          )}
        </div>
        <DetailDock sessionId={sessionId} item={selected} t={t} expanded={selected !== undefined} onClose={() => setSelected(undefined)} />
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
      <div className="cc-bar">
        <button
          type="button"
          className="cc-btn"
          disabled={selected === undefined}
          onClick={(event) => {
            // 用事件目标所在的文档取 dialog：ref 在不同宿主渲染模式下不保证被赋值。
            const box = (event.currentTarget as HTMLElement).ownerDocument.querySelector("dialog.cc-dialog");
            if (box instanceof HTMLDialogElement && !box.open) box.showModal();
          }}
        >
          {t("detail.open")}
        </button>
        {snapshot?.measurement === "estimate" ? <span className="cc-sub">{t("measure.notice")}</span> : null}
      </div>
    </div>
  );
}

export type { ComponentType };
