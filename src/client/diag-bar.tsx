/**
 * 按轮压缩的状态条：让"压缩没生效"不必查日志。
 *
 * M3 的验收前置是"跳过原因在诊断通道与面板上都可见"——首次开启压缩时如果看不到
 * 为什么没生效，用户只会觉得"开了没反应"。这里显示最近一条诊断：
 * 成功 pass / 跳过原因 / 错误，以及该会话是否已被停用。
 *
 * 纯展示组件：不取数、不轮询；数据由 `TrajectoryView` 传入。
 */
import type { ReactNode } from "react";
import type { LocaleKey } from "./locales.js";
import { latestEntry, type DiagEntry, type SessionDiag } from "./session-diag.js";

/** 状态条的渲染模型（纯数据，便于测试断言）。 */
export interface DiagBarModel {
  /** 三态：未开启 / 已开启有记录 / 已停用。 */
  tone: "off" | "active" | "tripped";
  /** 主标题文案键。 */
  titleKey: LocaleKey;
  /** 最近一条记录（没有则为 undefined）。 */
  entry?: DiagEntry;
}

/**
 * 从诊断快照算出状态条的模型。
 *
 * `enabled` 来自插件配置（面板自己读不到配置时传 undefined ⇒ 按"未开启"显示，
 * 因为二期默认关闭，而诊断路由在没有触发层时返回空记录）。
 */
export function diagBarModel(diag: SessionDiag | undefined, enabled: boolean): DiagBarModel {
  if (diag?.disabled === true) {
    return { tone: "tripped", titleKey: "diag.tripped", ...(latestEntry(diag) === undefined ? {} : { entry: latestEntry(diag) }) };
  }
  if (!enabled) return { tone: "off", titleKey: "diag.disabled" };
  const entry = latestEntry(diag);
  if (entry === undefined) return { tone: "active", titleKey: "diag.none" };
  const titleKey: LocaleKey =
    entry.kind === "pass" ? "diag.lastPass" : entry.kind === "error" ? "diag.error" : "diag.skip";
  return { tone: "active", titleKey, entry };
}

/** 一条记录的摘要文本（纯函数，供组件与测试共用）。 */
export function entrySummary(entry: DiagEntry, t: (key: LocaleKey) => string): string {
  const turn = t("diag.turn").replace("{turn}", String(entry.turn));
  if (entry.kind === "pass") {
    const edits = entry.edits ?? 0;
    const freed = entry.freedTokens ?? 0;
    return `${turn} · ${edits} ${t("diag.edits")} · ${t("diag.freed")} ${freed}`;
  }
  return `${turn} · ${entry.message}`;
}

export function DiagBar({
  diag,
  enabled,
  t,
}: {
  diag: SessionDiag | undefined;
  enabled: boolean;
  t: (key: LocaleKey) => string;
}): ReactNode {
  const model = diagBarModel(diag, enabled);
  return (
    <div className="cc-diag" data-tone={model.tone}>
      <span className="cc-diag-head">
        <span className="cc-diag-title">{t("diag.title")}</span>
        <span className="cc-tag">{t(model.titleKey)}</span>
      </span>
      {model.tone === "off" ? <div className="cc-note">{t("diag.off")}</div> : null}
      {model.entry === undefined ? null : (
        <div className="cc-diag-body" data-kind={model.entry.kind}>
          {entrySummary(model.entry, t)}
        </div>
      )}
    </div>
  );
}
