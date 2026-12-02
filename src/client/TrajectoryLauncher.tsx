/**
 * 没有右侧栏时的兜底入口：在页面右下角放一个悬浮按钮，点开就是压缩轨迹面板。
 * 宿主右侧栏可用时由 `index.tsx` 决定不挂载它。
 *
 * 以固定的扩展 id 自带样式，避免与宿主或其他插件的类名相撞。
 */
import { useSyncExternalStore, useState } from "react";
import { en, zh, type LocaleKey } from "./locales.js";
import { TabErrorBoundary, TrajectoryView } from "./TrajectoryView.js";
import { launcherStyles } from "./styles.js";

function translate(key: LocaleKey): string {
  const lang = typeof document === "undefined" ? "zh" : document.documentElement.lang;
  return (lang.toLowerCase().startsWith("zh") ? zh : en)[key] ?? key;
}

/** 宿主会话的当前选中项（`ctx.uiSession.adapter.current` 的快照 `key`）。 */
export interface CurrentSession {
  getSnapshot(): { key?: unknown };
  subscribe(listener: () => void): () => void;
}

export function useCurrentSessionId(current: CurrentSession | undefined): string | undefined {
  const subscribe = (listener: () => void): (() => void) => (current === undefined ? () => {} : current.subscribe(listener));
  const read = (): string | undefined => {
    const key = current?.getSnapshot().key;
    return typeof key === "string" ? key : undefined;
  };
  return useSyncExternalStore(subscribe, read, read);
}

export function TrajectoryLauncher({ current }: { current?: CurrentSession }) {
  const sessionId = useCurrentSessionId(current);
  const [open, setOpen] = useState(false);
  if (sessionId === undefined) return null;
  return (
    <div className="cc-launcher" data-open={open ? "true" : "false"}>
      <style>{launcherStyles}</style>
      {open ? (
        <div className="cc-launcher-panel">
          <TabErrorBoundary>
            <TrajectoryView sessionId={sessionId} />
          </TabErrorBoundary>
        </div>
      ) : null}
      <button
        type="button"
        className="cc-launcher-button"
        aria-pressed={open ? "true" : "false"}
        title={translate("tab.title")}
        onClick={() => setOpen((value) => !value)}
      >
        {translate("tab.title")}
      </button>
    </div>
  );
}
