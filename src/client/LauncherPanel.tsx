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
        {/* key={sessionId}：换会话时整体重建，快照 / 报错 / 展开 / 选中全部归零，
            不会在新会话加载期间继续渲染旧会话的树，也不会拿旧 ref.seq 去新会话取详情。 */}
        <TrajectoryView
          key={sessionId ?? ""}
          sessionId={sessionId}
          openTab={openTab}
          visible={visible ?? true}
        />
      </TabErrorBoundary>
    </div>
  );
}
