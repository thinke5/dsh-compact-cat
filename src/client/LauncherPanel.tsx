/**
 * 面板外壳：套上错误边界与尺寸，供主栏页面、侧栏面板和悬浮入口共用。
 */
import type { ReactNode } from "react";
import { TabErrorBoundary, TrajectoryView } from "./TrajectoryView.js";

export function TrajectoryPanel({
  sessionId,
  openTab,
  visible,
}: {
  sessionId: string | undefined;
  openTab?: () => void;
  visible?: boolean;
}): ReactNode {
  return (
    <div className="cc-panel-host">
      <TabErrorBoundary>
        <TrajectoryView sessionId={sessionId} openTab={openTab} visible={visible ?? true} />
      </TabErrorBoundary>
    </div>
  );
}
