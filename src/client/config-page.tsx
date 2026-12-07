/**
 * 插件页的配置表单。
 *
 * ⚠️ 宿主插件页**没有** schema 自动表单渲染器：`dsh-settings` 的 `describe()`
 * 会产出表单数据（schema / value / revision），`autoGenerate` 也只是透传字段，
 * 但客户端没有任何消费者去画它。表单必须由插件自己往 slot 注册自绘组件。
 *
 * **用 `plugins.bundle.config`（key = 包名），不是 `plugins.row.config`**：
 * 宿主的渲染条件是 `configured = ledger.bundles.has(openPkg.name)`
 * （`PluginManagerPage.tsx` L1817），而 row slot 的 key 是 `<包名>#<行 id>`
 * —— row slot 在当前宿主上不出现（live-compact 同样如此）。
 *
 * **不依赖 `@deepseek-ai/dsh-client-ui-primitives`**：实测 `globalThis.require`
 * 在宿主客户端包里取不到它（`hostPrimitives()` 返回 undefined，配置页静默不注册）。
 * 改用 `configForms.get(ns)` 返回的 scope（`getSnapshot` / `subscribe` / `set`）
 * 自绘控件 —— 与 dsh-context 同一路线。
 */
import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { PACKAGE_NAME } from "./constants.js";

/** 本插件在 profile 里的条目 id（`cordis.patch.yml` 的 `id`）。 */
export const CONFIG_NS = "compaction-spine";

/**
 * `plugins.bundle.config` 的 key：**包名**（`pkg.name`）。
 *
 * ⚠️ 与 `plugins.row.config` 的 key 规则**不同**：row 那个是 `<包名>#<行 id>`。
 * 写错就静默不出配置区块。
 */
export const BUNDLE_CONFIG_KEY = PACKAGE_NAME;

/** `configForms.get(ns)` 返回的 scope（宿主 `ConfigFormController` 的最小面）。 */
export interface SettingsScope {
  getSnapshot(): { status: string; value: unknown; writable: boolean };
  subscribe(listener: () => void): () => void;
  /** 写入一个字段（宿主内部走 `ctx.remote.settings.mutate`）。 */
  set(field: string, value: unknown): Promise<void>;
}

/** 宿主 `configForms` 服务的最小面。 */
export interface ConfigForms {
  get(namespace: string): SettingsScope;
  whileServed(namespaces: readonly string[], register: () => () => void): () => void;
}

/** 一个可配置字段的声明。 */
export interface FieldSpec {
  /** 配置键名。 */
  field: string;
  /** 标签文案键。 */
  label: string;
  /** 说明文案键。 */
  hint: string;
  /** 控件类型。 */
  kind: "boolean" | "number" | "text";
}

/** 布尔字段。 */
function booleanField(field: string, label: string, hint: string): FieldSpec {
  return { field, label, hint, kind: "boolean" };
}

/** 数字字段。 */
function numberField(field: string, label: string, hint: string): FieldSpec {
  return { field, label, hint, kind: "number" };
}

/** 文本字段。 */
function textField(field: string, label: string, hint: string): FieldSpec {
  return { field, label, hint, kind: "text" };
}

/** 常用组：默认展开。 */
export const BASIC_FIELDS: readonly FieldSpec[] = [
  booleanField("compactionEnabled", "config.compactionEnabled", "config.compactionEnabled.hint"),
  numberField("keepRecentTurns", "config.keepRecentTurns", "config.keepRecentTurns.hint"),
  numberField("minTokens", "config.minTokens", "config.minTokens.hint"),
  numberField("minGainTokens", "config.minGainTokens", "config.minGainTokens.hint"),
];

/** 高级组：折叠在 `<details>` 里。 */
export const ADVANCED_FIELDS: readonly FieldSpec[] = [
  numberField("maxEditsPerPass", "config.maxEditsPerPass", "config.maxEditsPerPass.hint"),
  textField("ledgerDir", "config.ledgerDir", "config.ledgerDir.hint"),
  numberField("recentTurns", "config.recentTurns", "config.recentTurns.hint"),
  booleanField("inspectorEnabled", "config.inspectorEnabled", "config.inspectorEnabled.hint"),
  // 一期预留键：当前不接管预设，压缩行为与宿主原版一致。
  booleanField("takeoverPresets", "config.takeoverPresets", "config.takeoverPresets.hint"),
];

export const ALL_FIELDS: readonly FieldSpec[] = [...BASIC_FIELDS, ...ADVANCED_FIELDS];

/** 从 scope 的 value 里读一个字段。 */
export function valueOf(snapshot: { value: unknown }, field: string): unknown {
  const value = snapshot.value;
  if (typeof value !== "object" || value === null) return undefined;
  return (value as Record<string, unknown>)[field];
}

/** slot 组件收到的 props（宿主注入 `t` / `view` / `useXxx` / `set`）。 */
export interface SettingsPageProps {
  t?: (key: string) => string;
  view?: string;
  /** 宿主按 `inject` 里的 hooks 名注入的订阅函数。 */
  useCompactCat?: (selector: (snapshot: SettingsSnapshot) => SettingsSnapshot) => SettingsSnapshot;
  /** 宿主注入的写入函数。 */
  set?: (field: string, value: unknown) => void;
}

/** 传给 `useCompactCat` 的快照形状。 */
export interface SettingsSnapshot {
  status: string;
  writable: boolean;
  value: Record<string, unknown>;
}

/**
 * 订阅 scope 并把快照映射成组件状态。
 *
 * 不依赖 `useSyncExternalStore`（宿主 React 版本可能不匹配）：用
 * `useState` + `useEffect` 订阅，卸载时摘掉。
 */
function useScope(scope: SettingsScope): SettingsSnapshot {
  const read = (): SettingsSnapshot => {
    const snapshot = scope.getSnapshot();
    const value =
      typeof snapshot.value === "object" && snapshot.value !== null
        ? (snapshot.value as Record<string, unknown>)
        : {};
    return { status: snapshot.status, writable: snapshot.writable, value };
  };
  const [state, setState] = useState<SettingsSnapshot>(read);
  useEffect(() => {
    const sync = (): void => setState(read());
    sync();
    return scope.subscribe(sync);
    // scope 在挂载期内不变；read 每次都重新读快照。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);
  return state;
}

/** 一个字段的控件行：左列标签 + 说明，右列控件。 */
function FieldRow({
  spec,
  snapshot,
  t,
  onSet,
}: {
  spec: FieldSpec;
  snapshot: SettingsSnapshot;
  t: (key: string) => string;
  onSet: (field: string, value: unknown) => void;
}): ReactNode {
  const raw = snapshot.value[spec.field];
  const disabled = !snapshot.writable;
  const id = `compact-cat-${spec.field}`;
  return (
    <div className="cc-config-row">
      <label className="cc-config-label" htmlFor={id}>
        {t(spec.label)}
      </label>
      <span className="cc-config-hint">{t(spec.hint)}</span>
      <div className="cc-config-control">
        {spec.kind === "boolean" ? (
          <span className="cc-config-switch">
            <input
              id={id}
              type="checkbox"
              checked={raw === true}
              disabled={disabled}
              onChange={(event) => onSet(spec.field, event.target.checked)}
            />
            <span className="cc-config-switch-track" />
            <span className="cc-config-switch-thumb" />
          </span>
        ) : spec.kind === "number" ? (
          <input
            id={id}
            type="number"
            className="cc-config-input"
            value={typeof raw === "number" ? String(raw) : ""}
            disabled={disabled}
            onChange={(event) => {
              const text = event.target.value;
              // 留空 = 清除覆盖（undefined 会从 patch 里去掉该键）。
              onSet(spec.field, text.trim().length === 0 ? undefined : Number(text));
            }}
          />
        ) : (
          <input
            id={id}
            type="text"
            className="cc-config-input"
            value={typeof raw === "string" ? raw : ""}
            disabled={disabled}
            onChange={(event) => onSet(spec.field, event.target.value)}
          />
        )}
      </div>
    </div>
  );
}

/** 配置页主体：只读 scope，不做乐观更新（写失败由宿主的 `set` 抛错）。 */
export function SettingsPage({ scope, t }: { scope: SettingsScope; t: (key: string) => string }): ReactNode {
  const snapshot = useScope(scope);
  if (snapshot.status !== "ready") {
    return <p className="cc-note">{t("config.loading")}</p>;
  }
  const onSet = (field: string, value: unknown): void => {
    void scope.set(field, value).catch(() => {
      // 写失败（revision 冲突等）由宿主抛错；这里不吞成静默成功。
    });
  };
  const rows = (specs: readonly FieldSpec[]): ReactNode =>
    specs.map((spec) => (
      <FieldRow key={spec.field} spec={spec} snapshot={snapshot} t={t} onSet={onSet} />
    ));
  return (
    <div className="cc-config">
      {!snapshot.writable ? <p className="cc-note">{t("config.unavailable")}</p> : null}
      <h4>{t("config.basic")}</h4>
      {rows(BASIC_FIELDS)}
      <details>
        <summary>{t("config.advanced")}</summary>
        {rows(ADVANCED_FIELDS)}
      </details>
    </div>
  );
}

/**
 * 构造 slot 组件：宿主注入 `t`，我们把 scope 传进去。
 *
 * `scope` 由调用方持有（`configForms.get(NS)` 的返回值）。
 */
export function createSettingsPage(scope: SettingsScope): ComponentType<SettingsPageProps> {
  return function SettingsPageSlot(props: SettingsPageProps): ReactNode {
    const t = props.t ?? ((key: string): string => key);
    // 列表页只给一行摘要，不画表单。
    if (props.view === "summary") return t("config.summary");
    return <SettingsPage scope={scope} t={t} />;
  };
}
