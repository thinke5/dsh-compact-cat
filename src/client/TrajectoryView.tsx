/**
 * 压缩轨迹侧栏视图。
 * 只读：轮询 host 的只读路由拿到上下文树，展开某一行时才按 seq 取原文。
 * 原文一律按文本渲染（pre / 纯文本节点），不当作 HTML。
 *
 * 组件只做薄绑定：条长口径、拍平、配色、tag、轮询与翻页、文案选择都在
 * `items.ts` / `poll.ts` / `i18n.ts` / `parse.ts` 里，由 node 测试直接断言。
 */
import { Component, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import type { ContextItem, DetailView, TrajectorySnapshot } from "../trajectory/types.js";
import { fetchDetail, fetchSnapshot } from "./api.js";
import { requestRestore } from "./restore.js";
import { catalogForTool, fetchPolicies, type PolicyCatalogData } from "./policies.js";
import { fetchSessionDiag, type SessionDiag } from "./session-diag.js";
import { DiagBar } from "./diag-bar.js";
import { DOCK_DEFAULT, Icon, SplitHandle } from "./chrome.js";
import { detailHead } from "./detail-label.js";
import { DEFAULT_DETAIL_TAB, DETAIL_TABS, type DetailTab } from "./detail-tabs.js";
import { PolicyPanel } from "./policy-panel.js";
import type { PolicyCatalogEntry } from "./policies.js";
import { isEmptyPair, resultPairOf, type ResultSection } from "./result-pair.js";
import { DETAIL_MEASURE_KEY, currentLang, measureKey, translatorFor } from "./i18n.js";
import { barWidth, fateMark, fateTitleKey, flattenItems, itemTokens, maxItemTokens, signatureOf, tagText, tintOf } from "./items.js";
import {
  PAGE,
  POLL_INTERVAL,
  REQUEST_TIMEOUT,
  nextTurnsParam,
  shouldFetch,
  timeoutSignal,
} from "./poll.js";
import { hintKeyOf, isRetryablePending, nextDelay, statusOf } from "./failure.js";
import { defaultOpenTurns, reconcileOpenTurns } from "./turn-state.js";
import { LoadEarlier, TurnBlock, formatTokens } from "./turns.js";
import { en, type LocaleKey } from "./locales.js";
// 样式注入抽到 `style.ts`：插件页的配置表单也要调，放这里会形成循环导入。
import { ensureStyle } from "./style.js";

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

/** 默认展开的轮数：只有最新一轮展开，前面几轮仍逐条列出，但各自收起。 */
const DEFAULT_OPEN_TURNS = 1;

/** 可见性、报错、子调用数的徽标。 */
function Badges({ item, t }: { item: ContextItem; t: Translator }) {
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
      {item.children.length > 0 ? (
        <span className="cc-badge">{`${item.children.length} ${t("badge.children")}`}</span>
      ) : null}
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
  // 分子分母共用 `itemTokens`：行内数字与条长归一化必须是同一个口径。
  const tokens = itemTokens(item);
  const tag = tagText(item);
  // 只给调用 / 子调用标处理结果：其它条目本来就不会被压缩策略处理，标"留"是噪音。
  const fate = item.kind === "call" || item.kind === "sub" ? fateMark(item) : undefined;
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
      aria-expanded={collapsible ? expanded : undefined}
      tabIndex={0}
      onClick={() => onSelect(item)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(item);
        } else if (collapsible && event.key === "ArrowRight" && !expanded) {
          event.preventDefault();
          onToggle(item.id);
        } else if (collapsible && event.key === "ArrowLeft" && expanded) {
          event.preventDefault();
          onToggle(item.id);
        }
      }}
    >
      <div className="cc-main">
        <span
          className="cc-caret"
          // 展开/收起是独立操作：点它不选中这一行。
          role={collapsible ? "button" : undefined}
          tabIndex={collapsible ? 0 : undefined}
          aria-label={collapsible ? (expanded ? t("toolbar.collapse") : t("toolbar.expand")) : undefined}
          onClick={(event) => {
            if (collapsible) {
              event.stopPropagation();
              onToggle(item.id);
            }
          }}
          onKeyDown={(event) => {
            if (!collapsible) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.stopPropagation();
              onToggle(item.id);
            }
          }}
        >
          {collapsible ? (expanded ? "▾" : "▸") : ""}
        </span>
        <span className="cc-dot" />
        {fate !== undefined ? (
          <span className="cc-fate" data-fate={fate} title={t(fateTitleKey(fate))}>
            {fate}
          </span>
        ) : null}
        {tag !== undefined ? <span className="cc-tag">{tag}</span> : null}
        <span className="cc-label" title={item.label}>
          {signatureOf(item)}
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

/** 递归渲染：子调用可能还有子调用，只展一层会把更深层悄悄丢掉。 */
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
            <TurnItem
              key={child.id}
              item={child}
              depth={depth + 1}
              t={t}
              expandedIds={expandedIds}
              selectedId={selectedId}
              max={max}
              onToggle={onToggle}
              onSelect={onSelect}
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
    // token 口径必须写明：宿主计量与字符估算不能混着读。
    [t(measureKey(snapshot.measurement)), t("detail.measure")],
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

/**
 * 策略目录的取数状态。
 *
 * 只在「策略」tab 打开时才取（与原文一样按需），成功后缓存整表——
 * 目录是静态数据，换条目不需要重取。失败保持 `undefined`，面板据此显示
 * "读不到策略清单"，而不是把"没有策略"冒充成结果。
 */
function usePolicyCatalog(): {
  catalog: PolicyCatalogData | undefined;
  ensure: () => void;
} {
  const [catalog, setCatalog] = useState<PolicyCatalogData | undefined>();
  const [attempted, setAttempted] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const ensure = useCallback(() => {
    if (attempted) return;
    setAttempted(true);
    const controller = new AbortController();
    const handle = timeoutSignal(controller.signal, REQUEST_TIMEOUT);
    fetchPolicies((input, init) => fetch(input, init), undefined, handle.signal)
      .then((value) => {
        if (!alive.current) return;
        setCatalog(value);
      })
      .catch(() => {
        // 目录只是辅助信息：取不到不是面板错误，下次打开 tab 会重试。
        if (!alive.current) return;
        setAttempted(false);
      })
      .finally(() => handle.dispose());
  }, [attempted]);
  return { catalog, ensure };
}

/** 详情面板：参数、原始 JSON、结果都是按文本渲染的纯文本。 */
function DetailBody({
  detail,
  t,
  item,
  policies,
  onRestore,
}: {
  detail: DetailView;
  t: Translator;
  item?: ContextItem;
  /** 该工具可能应用的策略；`undefined` 表示目录还没取到。 */
  policies?: readonly PolicyCatalogEntry[];
  /** 恢复意图：由外层提供，缺省时不渲染恢复按钮。 */
  onRestore?: () => Promise<void>;
}) {
  const [tab, setTab] = useState<DetailTab>(DEFAULT_DETAIL_TAB);
  const { catalog, ensure } = usePolicyCatalog();
  useEffect(() => {
    if (tab === "policy") ensure();
  }, [tab, ensure]);
  return (
    <>
      <div className="cc-tabs">
        {DETAIL_TABS.map(([key, label]) => (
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
          <dd>
            {`${detail.tokens.input}`}
            {/* 详情 token 恒为字符估算（trajectory/detail.ts 不走宿主 meter），必须可见。 */}
            <span className="cc-note">{` · ${t(DETAIL_MEASURE_KEY)}`}</span>
          </dd>
        </dl>
      ) : null}
      {tab === "args" ? (
        <pre className="cc-pre">{detail.arguments ?? t("detail.noArgs")}</pre>
      ) : null}
      {tab === "raw" ? <pre className="cc-pre">{detail.raw ?? ""}</pre> : null}
      {tab === "policy" ? (
        <PolicyPanel
          item={item}
          t={t}
          policies={
            policies ??
            (catalog === undefined ? undefined : catalogForTool(catalog, item?.tool))
          }
          {...(onRestore === undefined ? {} : { onRestore })}
        />
      ) : null}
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
 * 结果的两栏：顺序与取舍来自纯函数 `resultPairOf`。
 * 两者都按文本渲染，绝不当作 HTML。
 */
function ResultPair({ detail, t }: { detail: DetailView; t: Translator }) {
  const pair = resultPairOf(detail);
  if (isEmptyPair(pair)) return <pre className="cc-pre">{t("detail.noResult")}</pre>;
  const labels: Record<ResultSection["part"], [LocaleKey, LocaleKey]> = {
    rendered: ["detail.rendered", "detail.noRender"],
    raw: ["detail.rawResult", "detail.noRawResult"],
  };
  return (
    <div className="cc-pairs">
      {pair.map((section) => (
        <section key={section.part} className="cc-pair" data-part={section.part}>
          <div className="cc-pairhead">{t(labels[section.part][0])}</div>
          {section.missing ? (
            <div className="cc-note">{t(labels[section.part][1])}</div>
          ) : (
            <pre className="cc-pre">{section.text}</pre>
          )}
        </section>
      ))}
    </div>
  );
}

/**
 * 详情区：高度由外面的分隔线决定，内部撑满滚动。
 *
 * 整块用 `key={item.id}` 重建（见调用处），所以这里不需要在 effect 里清空旧详情：
 * 换条目时组件整体换新，不会多画一帧旧内容。
 */
function DetailDock({
  sessionId,
  item,
  t,
  onClose,
  onRestore,
}: {
  sessionId: string;
  item: ContextItem;
  t: Translator;
  onClose: () => void;
  /** 恢复意图（发 POST，真正的写入在 marker 轮次里）。 */
  onRestore?: () => Promise<void>;
}) {
  const [detail, setDetail] = useState<DetailView | undefined>();
  const [failed, setFailed] = useState(false);
  const seq = item.ref.seq;
  const sub = item.ref.subCallId;
  useEffect(() => {
    const controller = new AbortController();
    const handle = timeoutSignal(controller.signal, REQUEST_TIMEOUT);
    fetchDetail((input, init) => fetch(input, init), sessionId, seq, sub, handle.signal)
      .then((value) => {
        // 过期响应不能覆盖新状态：卸载 / 换条目后这个 promise 仍可能落地。
        if (controller.signal.aborted) return;
        setDetail(value);
      })
      .catch(() => {
        // 超时也算失败；只有外层中止（卸载 / 换条目）才静默。
        if (controller.signal.aborted) return;
        setFailed(true);
      })
      .finally(() => handle.dispose());
    return () => {
      controller.abort();
      handle.dispose();
    };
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
          <DetailBody detail={detail} t={t} item={item} {...(onRestore === undefined ? {} : { onRestore })} />
        )}
      </section>
    </div>
  );
}

/**
 * 取数：轮询宿主只读路由。
 *
 * - `turns` 是本面板显式下发的窗口，0 表示走宿主配置的默认窗口；
 * - `nonce` 变化即重新取数（重试按钮靠它，ref 递增不会让 effect 重跑）；
 * - 每次请求都带超时，否则挂起的请求让 `finally` 永不执行、轮询彻底停摆；
 * - 失败按连续次数退避；成功后失败计数清零；
 * - 暂态 404（重启后路由/会话尚未就绪）在 `PENDING_ATTEMPTS` 次内静默重试，
 *   不写成失败状态——否则表现为“重启后先显示失败，刷新后成功”。
 */
function useTrajectory(sessionId: string | undefined, visible: boolean) {
  const [snapshot, setSnapshot] = useState<TrajectorySnapshot | undefined>();
  // 保存失败原因（状态码或网络错误），面板据此给出可读的诊断。
  const [error, setError] = useState<string | undefined>();
  // 失败的状态码：决定提示文案（只有 401/403 才说登录凭据）。
  const [status, setStatus] = useState<number | undefined>();
  const [turns, setTurns] = useState(0);
  // 重试计数：必须是有 state 的依赖，`ref.current` 变化不会触发重渲染。
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!shouldFetch(sessionId, visible)) return;
    const session = sessionId as string;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    // 连续 404 的次数：与 `failures` 分开记，404 期间不参与退避。
    let pending = 0;
    const schedule = (delay: number): void => {
      timer = setTimeout(() => void tick(), delay);
    };
    const tick = async (): Promise<void> => {
      const handle = timeoutSignal(controller.signal, REQUEST_TIMEOUT);
      try {
        const next = await fetchSnapshot(
          (input, init) => fetch(input, init),
          session,
          turns,
          handle.signal,
        );
        // 外层已中止（卸载 / 换会话）：这是过期响应，不能覆盖新状态。
        if (controller.signal.aborted) return;
        setSnapshot(next);
        setError(undefined);
        setStatus(undefined);
        failures = 0;
        pending = 0;
        schedule(POLL_INTERVAL);
      } catch (reason) {
        // 只有外层中止才彻底停；超时按一次失败处理，否则轮询会被挂起的请求拖死。
        if (controller.signal.aborted) return;
        const code = handle.timedOut() ? undefined : statusOf(reason);
        if (isRetryablePending(code, pending + 1)) {
          pending += 1;
          schedule(nextDelay(code, failures));
          return;
        }
        failures += 1;
        pending = 0;
        setStatus(code);
        setError(
          handle.timedOut() ? "timeout" : ((reason as Error)?.message ?? "unknown"),
        );
        schedule(nextDelay(code, failures));
      } finally {
        handle.dispose();
      }
    };
    void tick();
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [sessionId, turns, visible, nonce]);
  const reload = useCallback(() => setNonce((value) => value + 1), []);
  return { snapshot, error, status, turns, setTurns, reload };
}

/**
 * 一直拿不到数据时提示用户：通常是浏览器没拿到宿主的认证 cookie。
 *
 * 面板不可见时不计时：不可见时根本不会发请求，8 秒后弹“可能没有登录凭据”是在误导。
 */
function SlowNotice({ t, visible }: { t: Translator; visible: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!visible) return;
    const timer = setTimeout(() => setSlow(true), 8000);
    return () => clearTimeout(timer);
  }, [visible]);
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

/**
 * 取 per-session 诊断：与轨迹同一节奏轮询。
 *
 * 失败静默：诊断只是辅助信息，取不到不该让整个面板报失败。
 * 404（路由/会话尚未就绪）同样静默，与 `useTrajectory` 的暂态处理一致。
 */
function useSessionDiag(sessionId: string | undefined, visible: boolean) {
  const [diag, setDiag] = useState<SessionDiag | undefined>();
  useEffect(() => {
    if (sessionId === undefined || !visible) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (): void => {
      const controller = new AbortController();
      const handle = timeoutSignal(controller.signal, REQUEST_TIMEOUT);
      fetchSessionDiag((input, init) => fetch(input, init), sessionId, handle.signal)
        .then((value) => {
          if (!cancelled) setDiag(value);
        })
        .catch(() => {
          // 诊断取不到不影响主面板：保持上一次的结果。
        })
        .finally(() => {
          handle.dispose();
          if (!cancelled) timer = setTimeout(tick, POLL_INTERVAL);
        });
    };
    tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [sessionId, visible]);
  return diag;
}

export function TrajectoryView({ sessionId, openTab, visible = true }: ViewProps) {
  // 语言只在首帧取一次：宿主不提供可订阅的语言变化事件，换语言要刷新面板才生效。
  const t = useMemo(() => translatorFor(currentLang()), []);
  useEffect(ensureStyle, []);
  // 轮数 0 表示宿主配置的默认窗口；翻页在 useTrajectory 里换算成追加量。
  const { snapshot, error, status, turns, setTurns, reload } = useTrajectory(sessionId, visible);
  const diag = useSessionDiag(sessionId, visible);
  // 是否开启由诊断路由回传的**真实配置值**决定，不再靠"诊断里有没有记录"推断：
  // 推断在"还没跑过一轮"时必然误报成未开启（这正是用户看到的现象）。
  const diagEnabled = diag?.enabled ?? false;
  // 展开的轮次集合：在里面就展开。默认只有最新一轮，见下面的对账 effect。
  const [openTurns, setOpenTurns] = useState<ReadonlySet<number>>(new Set());
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ContextItem | undefined>();
  const [dock, setDock] = useState(DOCK_DEFAULT);

  const loaded = useMemo(() => snapshot?.turns ?? [], [snapshot]);
  const allItems = useMemo(
    () => flattenItems(loaded.flatMap((turn) => turn.items)),
    [loaded],
  );
  const max = useMemo(() => maxItemTokens(allItems), [allItems]);

  // 默认展开最新的 DEFAULT_OPEN_TURNS 轮；对账规则见 `turn-state.ts`。
  // 快照到达后按“新轮次用默认规则、已见轮次保留用户选择”算一次完整结果再写入，
  // 不在 updater 里边读边改 ref：updater 可能在渲染阶段才求值，读到的会是已经更新过的 ref。
  const seen = useRef<ReadonlySet<number>>(new Set());
  const seenKey = useRef("");
  const openTurnsRef = useRef<ReadonlySet<number>>(openTurns);
  openTurnsRef.current = openTurns;
  useEffect(() => {
    const turnIds = loaded.map((turn) => turn.turn);
    if (turnIds.length === 0) return;
    const key = turnIds.join(",");
    // 同一批轮次只对账一次：effect 重跑（严格模式）时不能再把用户的选择冲掉。
    if (key === seenKey.current) return;
    const next = reconcileOpenTurns(turnIds, seen.current, openTurnsRef.current, DEFAULT_OPEN_TURNS);
    seen.current = new Set(turnIds);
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

  if (sessionId === undefined || sessionId.length === 0) {
    return (
      <div className="cc-root" data-density="compact">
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
  // 翻页：不小于「已加载轮数 + 一页」，宿主默认窗口更大时列表也不会变短。
  const loadEarlier = (): void =>
    setTurns(nextTurnsParam(snapshot?.turnCount ?? loaded.length, turns, PAGE));
  return (
    <div className="cc-root" data-density="compact">
      <DiagBar diag={diag} enabled={diagEnabled} t={t} />
      {snapshot !== undefined ? <Stats snapshot={snapshot} t={t} /> : null}
      {snapshot !== undefined && error !== undefined ? (
        <div className="cc-note cc-stale" role="status">
          {`${t("state.stale")} · ${error}`}
        </div>
      ) : null}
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
          {!visible ? (
            <div className="cc-empty">
              <div>{t("state.paused")}</div>
            </div>
          ) : error !== undefined && snapshot === undefined ? (
            <div className="cc-empty">
              <div className="cc-error">{`${t("state.error")} · ${error}`}</div>
              <div className="cc-note">{t(hintKeyOf(status))}</div>
              <button type="button" className="cc-btn" onClick={reload}>
                {t("state.retry")}
              </button>
            </div>
          ) : snapshot === undefined ? (
            <div className="cc-empty">
              <div>{t("state.loading")}</div>
              <SlowNotice t={t} visible={visible} />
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
                  onClick={loadEarlier}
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
              {/* key={item.id}：换条目时整体重建，不会多画一帧旧详情。 */}
              <DetailDock
                key={selected.id}
                sessionId={sessionId}
                item={selected}
                t={t}
                onClose={() => setSelected(undefined)}
                {...(selected.ref.seq === undefined
                  ? {}
                  : {
                      onRestore: () =>
                        requestRestore(
                          (input, init) => fetch(input, init),
                          sessionId,
                          `cc:${sessionId}:${selected.ref.seq}`,
                          Date.now(),
                        ).then(() => {
                          // 恢复在 marker 轮次里才真正落盘：先重新取数，失败也静默
                          // （轮询会再来一次）。
                          reload();
                        }),
                    })}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export type { ComponentType };
