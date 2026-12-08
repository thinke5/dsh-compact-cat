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
  /** 还没跑过一轮时的说明（含阈值），让"开了没反应"能自解释。 */
  idleNote?: string;
}

/**
 * 从诊断快照算出状态条的模型。
 *
 * `enabled` 必须是诊断路由回传的**真实配置值**，不能靠"诊断里有没有记录"推断：
 * 推断在"配置已开、但还没跑过一轮"时必然误报成未开启。
 */
export function diagBarModel(diag: SessionDiag | undefined, enabled: boolean): DiagBarModel {
  if (diag?.disabled === true) {
    const entry = latestEntry(diag);
    return {
      tone: "tripped",
      titleKey: "diag.tripped",
      ...(entry === undefined ? {} : { entry }),
    };
  }
  if (!enabled) return { tone: "off", titleKey: "diag.disabled" };
  // 配置开着但触发层没装上：回传的阈值是兜底值，**不能**显示成真实阈值。
  // 这是"装了没生效"，与"还没跑到阈值"是两码事。
  if (diag?.installed === false) return { tone: "off", titleKey: "diag.notInstalled" };
  const entry = latestEntry(diag);
  if (entry === undefined) {
    // 已开启但还没有任何记录：说清阈值，避免用户以为开关没生效。
    const minTokens = diag?.minTokens;
    return {
      tone: "active",
      titleKey: "diag.none",
      ...(minTokens === undefined ? {} : { idleNote: `minTokens=${minTokens}` }),
    };
  }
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
      {model.idleNote === undefined ? null : (
        <div className="cc-note">{`${t("diag.none")} · ${model.idleNote}`}</div>
      )}
      {model.entry === undefined ? null : (
        <div className="cc-diag-body" data-kind={model.entry.kind}>
          {entrySummary(model.entry, t)}
        </div>
      )}
    </div>
  );
}
