/**
 * 面板与插件页样式的注入。
 *
 * 单独成模块：`TrajectoryView`（侧栏面板）与 `index.tsx`（插件页配置表单）都要调用，
 * 而 `index.tsx` 会 import `TrajectoryView` —— 放在那里会形成循环导入。
 *
 * ⚠️ 插件页**不在** `.cc-root` 里：侧栏面板的根元素才有那个 class。
 * 所以插件页的样式选择器不能依赖 `.cc-root` 的 CSS 变量，
 * 否则变量取不到、整块样式失效（表现为"样式错乱"）。
 */
import styles from "./styles.css?inline";

/** 样式只按 id 注入一次：侧栏、主栏与插件页可能同时存在多个实例。 */
export const STYLE_ID = "compact-cat-styles";

/** 注入样式；已存在就复用（按 id 去重，避免样式节点随面板开关反复增减）。 */
export function ensureStyle(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID) !== null) return;
  const node = document.createElement("style");
  node.id = STYLE_ID;
  node.textContent = styles;
  document.head.append(node);
}
