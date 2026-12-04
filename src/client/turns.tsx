/**
 * 轮次列表：单个轮次块，以及“加载更早的轮次”。
 */
import type { ReactNode } from "react";
import type { ContextItem, TurnNode } from "../trajectory/types.js";
import type { LocaleKey } from "./locales.js";

type Translator = (key: LocaleKey) => string;

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}m`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

interface TurnProps {
  turn: TurnNode;
  t: Translator;
  collapsed: boolean;
  expandedIds: ReadonlySet<string>;
  selectedId: string | undefined;
  max: number;
  /** 渲染轮次内的一行条目（由视图提供，因为行要能选中并打开详情）。 */
  renderItem: (item: ContextItem, depth: number) => ReactNode;
  onToggleTurn: (turn: number) => void;
}

export function TurnBlock({ turn, t, collapsed, renderItem, onToggleTurn }: TurnProps) {
  const note = turn.note.length > 0 ? turn.note : "";
  return (
    <>
      <div
        className="cc-row"
        data-kind="turn"
        onClick={() => onToggleTurn(turn.turn)}
        role="row"
        aria-expanded={!collapsed}
        tabIndex={0}
        onKeyDown={(event) => {
          // 鼠标能点的，键盘也要能点：Enter 与 Space 都开合这一轮。
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onToggleTurn(turn.turn);
          }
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
          {turn.items.map((item) => renderItem(item, 1))}
        </>
      )}
    </>
  );
}

/** 列表顶部的“加载更早的轮次”；已无更早历史时由调用方不渲染。 */
export function LoadEarlier({ label, onClick }: { label: string; onClick: () => void }): ReactNode {
  return (
    <button type="button" className="cc-loadmore" onClick={onClick}>
      {label}
    </button>
  );
}
