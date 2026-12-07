/**
 * 详情区的"策略"tab：这条条目被压缩的记录。
 *
 * 显示策略 id + 版本、判定、理由，以及 fate（被我们压缩 / 被宿主覆盖 / 已恢复）。
 * **恢复按钮只在 M5 接上写路由后可用**；这里先只展示记录，按钮留到 M5。
 *
 * 纯展示：不取数（记录已在 `ContextItem.policy` / `fate` 上）。
 */
import { useState } from "react";
import type { ReactNode } from "react";
import type { ContextItem } from "../trajectory/types.js";
import type { LocaleKey } from "./locales.js";
import { fateKeyOf } from "./items.js";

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

export function PolicyPanel({
  item,
  t,
  onRestore,
}: {
  /** 条目可能缺省（详情按 seq 取数，未必对应当前选中行）。 */
  item?: ContextItem;
  t: (key: LocaleKey) => string;
  /** M5 起提供：发一次恢复意图（真正的写入由 marker turn 执行）。 */
  onRestore?: () => Promise<void>;
}): ReactNode {
  const policy = item?.policy;
  // 调用与结果可能分开处理：结果被压时记在 resultFate 上。
  const fate = item?.fate ?? item?.resultFate;

  if (policy === undefined && fate === undefined) {
    return <div className="cc-note">{t("policy.none")}</div>;
  }
  // 只有"被我们压掉且尚未恢复"的条目才提供恢复按钮。
  const restorable = onRestore !== undefined && (fate === "prune" || fate === "extract");
  return (
    <div className="cc-policy">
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
      {restorable ? <RestoreButton t={t} onRestore={onRestore} /> : null}
    </div>
  );
}
