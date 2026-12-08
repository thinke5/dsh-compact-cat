/**
 * 详情区的"策略"tab：这条条目的压缩记录 + 该工具可能应用的策略。
 *
 * 两部分：
 *
 * 1. **这条条目的记录**——命中的策略 id、判定、理由，以及 fate（被我们压缩 /
 *    被宿主覆盖 / 已恢复）。数据来自条目本身（`ContextItem.policy` / `fate`）。
 * 2. **可能应用的策略**——按工具过滤出的策略清单，按求值优先级排列。
 *    这是"为什么没压我"的直接答案：能看到有哪些规则可能命中、以及哪几条
 *    必须过 survivor gate。
 *
 * 纯展示：不取数。策略清单由调用方（`TrajectoryView`）拉好后传进来，
 * 这样 `PolicyPanel` 仍然可以被 `renderToStaticMarkup` 直接渲染。
 */
import { useState } from "react";
import type { ReactNode } from "react";
import type { ContextItem } from "../trajectory/types.js";
import type { PolicyCatalogEntry } from "./policies.js";
import type { LocaleKey } from "./locales.js";
import type { Translator } from "./i18n.js";
import { fateKeyOf } from "./items.js";

/** 目录里一条策略的一行说明。 */
function policySummary(entry: PolicyCatalogEntry, t: Translator): string {
  const scope = entry.tools.includes("*") ? t("policy.allTools") : entry.tools.join("、");
  const parts = [scope];
  if (entry.cross) parts.push(t("policy.cross"));
  if (entry.gated) parts.push(t("policy.gated"));
  return parts.join(t("policy.separator"));
}

/**
 * 恢复按钮。
 *
 * 独立组件：只在 `onRestore` 存在时渲染，所以 `PolicyPanel` 本身不持有 state
 * ——纯展示组件可以被 `renderToStaticMarkup` 直接调用做输出断言。
 */
function RestoreButton({
  t,
  onRestore,
}: {
  t: (key: LocaleKey) => string;
  onRestore: () => Promise<void>;
}): ReactNode {
  const [restoring, setRestoring] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <div className="cc-policy-action">
      <button
        type="button"
        className="cc-btn"
        disabled={restoring}
        onClick={() => {
          setRestoring(true);
          setFailed(false);
          void onRestore()
            .catch(() => setFailed(true))
            .finally(() => setRestoring(false));
        }}
      >
        {restoring ? t("policy.restoring") : t("policy.restore")}
      </button>
      <span className="cc-policy-hint">{t("policy.restoreHint")}</span>
      {failed ? <span className="cc-error">{t("detail.failed")}</span> : null}
    </div>
  );
}

/**
 * 区块标题。
 *
 * 两块各自带标题，是因为它们回答两个不同的问题：
 * 第 1 块是"这条**已经**被谁处理了"，第 2 块是"这条**还可能**被谁处理"。
 * 只靠字段顺序区分时，未压缩条目两块内容看起来很像（都只有策略 id），
 * 用户分不清哪个是事实、哪个是可能。
 */
function SectionHead({ title, hint }: { title: string; hint?: string }): ReactNode {
  return (
    <div className="cc-policy-section-head">
      <b>{title}</b>
      {hint === undefined ? null : <span className="cc-note">{hint}</span>}
    </div>
  );
}

/**
 * 第 1 块：本条目命中的策略。
 *
 * 三个来源都要说清楚，因为它们语义不同：命中的策略（`policy`）、处理结果
 * （`fate`）、以及"都没有"时的说明。缺一条就会出现"这里有空白，是没压吗"。
 */
function HitSection({
  item,
  t,
}: {
  item?: ContextItem;
  t: Translator;
}): ReactNode {
  const policy = item?.policy;
  // 调用与结果可能分开处理：结果被压时记在 resultFate 上。
  const fate = item?.fate ?? item?.resultFate;
  return (
    <section className="cc-policy-section">
      <SectionHead title={t("policy.hit")} hint={t("policy.hitHint")} />
      {policy === undefined && fate === undefined ? (
        <div className="cc-note">{t("policy.none")}</div>
      ) : (
        <dl className="cc-kv">
          {policy === undefined ? null : (
            <>
              <dt>{t("policy.id")}</dt>
              <dd>{policy.policy}</dd>
              <dt>{t("policy.action")}</dt>
              <dd>{policy.decision.action}</dd>
              <dt>{t("policy.reason")}</dt>
              <dd>{policy.decision.reason}</dd>
            </>
          )}
          {fate === undefined ? null : (
            <>
              <dt>{t("detail.decision")}</dt>
              <dd>{t(fateKeyOf(fate))}</dd>
            </>
          )}
        </dl>
      )}
    </section>
  );
}

/**
 * 第 2 块："可能应用的策略"清单。
 *
 * 三个态都要说清楚，否则用户看到空白会以为是没压：
 * - 工具未知（子调用等）⇒ 说明无法判定，不列全表冒充；
 * - 清单没取到（路由没注册 / 读取失败）⇒ 明确写"读不到"，不是"没有"；
 * - 清单里一条都不适用 ⇒ 说明该工具当前没有策略。
 */
function ApplicablePolicies({
  tool,
  entries,
  state,
  t,
}: {
  tool?: string;
  entries: readonly PolicyCatalogEntry[];
  /** `undefined` = 还没取到（加载中或读取失败由调用方决定怎么显示）。 */
  state: "unknown" | "ready";
  t: Translator;
}): ReactNode {
  const note = (key: LocaleKey): ReactNode => <div className="cc-note">{t(key)}</div>;
  const body = (() => {
    if (tool === undefined || tool.length === 0) return note("policy.noTool");
    if (state === "unknown") return note("policy.catalogUnavailable");
    if (entries.length === 0) return note("policy.noApplicable");
    return (
      <>
        <ul className="cc-policy-list">
          {entries.map((entry) => (
            <li key={entry.id}>
              <code>{entry.id}</code>
              <span className="cc-policy-scope">{policySummary(entry, t)}</span>
            </li>
          ))}
        </ul>
        {/* 命中一条即停（先命中者胜），所以列出来的是"可能"，不是"都会执行"。 */}
        <div className="cc-note">{t("policy.firstMatch")}</div>
      </>
    );
  })();
  return (
    <section className="cc-policy-section">
      <SectionHead
        title={t("policy.applicable")}
        hint={tool === undefined || tool.length === 0 ? undefined : tool}
      />
      {body}
    </section>
  );
}

export function PolicyPanel({
  item,
  t,
  onRestore,
  policies,
}: {
  /** 条目可能缺省（详情按 seq 取数，未必对应当前选中行）。 */
  item?: ContextItem;
  t: Translator;
  /** M5 起提供：发一次恢复意图（真正的写入由 marker turn 执行）。 */
  onRestore?: () => Promise<void>;
  /** 该工具可能应用的策略；缺省表示没取到。 */
  policies?: readonly PolicyCatalogEntry[];
}): ReactNode {
  // 只有"被我们压掉且尚未恢复"的条目才提供恢复按钮。
  const fate = item?.fate ?? item?.resultFate;
  const restorable = onRestore !== undefined && (fate === "prune" || fate === "extract");
  return (
    <div className="cc-policy">
      {/* 1. 命中的策略：这条已经被谁、被怎么处理了。 */}
      <HitSection item={item} t={t} />
      {/* 2. 可能应用的策略：按工具过滤的规则清单，按优先级排列。 */}
      <ApplicablePolicies
        tool={item?.tool}
        entries={policies ?? []}
        state={policies === undefined ? "unknown" : "ready"}
        t={t}
      />
      {restorable ? <RestoreButton t={t} onRestore={onRestore} /> : null}
    </div>
  );
}
