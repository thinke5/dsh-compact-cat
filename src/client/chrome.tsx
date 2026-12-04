/**
 * 面板外壳的小部件：图标、列表与详情之间的可拖拽分隔线。
 *
 * 图标用内联 SVG（`currentColor`，跟随宿主的文本色），不引入图标依赖。
 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

/**
 * 图标一律 1.75 描边、圆头圆角，按 16px 网格画。
 *
 * 折叠 / 展开是一对镜像的“箭头向轨道收拢”符号：上行左上箭头、下行右下箭头就是收起，
 * 反过来就是展开。两态除了镜像，行距也会张开 / 收拢（见 styles 的 `.cc-fold`），
 * 所以“展开”读作两张撑开的行，“折叠”读作一段挤紧的行列。
 */
const PATHS = {
  collapse: [
    "M9.5 14.5 15.5 8.5",
    "M15.5 12.6v-4.1h-4.1",
    "M14.5 17.5 8.5 23.5",
    "M8.5 19.4v4.1h4.1",
  ],
  expand: [
    "M9.5 17.5 15.5 23.5",
    "M15.5 19.4v4.1h-4.1",
    "M14.5 14.5 8.5 8.5",
    "M8.5 12.6v-4.1h4.1",
  ],
  close: ["M6 6l12 12", "M18 6L6 18"],
} as const;

export type IconName = keyof typeof PATHS;

/** 图标名清单：供测试断言没有多余图标。 */
export const ICON_NAMES = Object.keys(PATHS) as IconName[];

export function Icon({ name, size = 14 }: { name: IconName; size?: number }): ReactNode {
  return (
    <svg
      className="cc-icon"
      data-name={name}
      viewBox="0 0 32 32"
      width={size}
      height={size}
      style={{ display: "grid", columnGap: 0 }}
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name].map((d) => (
        <path
          key={d}
          d={d}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </svg>
  );
}

/** 允许的详情区高度（px）：太矮装不下字段，太高会把列表挤没。 */
export const DOCK_MIN = 120;
export const DOCK_DEFAULT = 260;

/** 详情区高度上限：窗口高度的七成，且不低于下限。 */
export function dockCeiling(innerHeight: number): number {
  return Math.max(DOCK_MIN, Math.round(innerHeight * 0.7));
}

/** 拖拽后的详情区高度：往上拖（dy 为负）详情变高，夹在上下限之间。 */
export function dockHeightAt(startHeight: number, startY: number, clientY: number, innerHeight: number): number {
  const next = startHeight - (clientY - startY);
  return Math.min(dockCeiling(innerHeight), Math.max(DOCK_MIN, next));
}

/** 当前视口高度；没有 DOM（node 测试）时退回一个合理值。 */
export function viewportHeight(): number {
  return typeof window === "undefined" ? 800 : window.innerHeight;
}

/** 拖拽中挂在 window 上的事件名：卸载时必须成对摘掉，含 pointercancel。 */
export const DRAG_EVENTS = ["pointermove", "pointerup", "pointercancel"] as const;

/** 列表与详情之间的拖拽分隔线：上下拖动改详情区高度，双击复位。 */
export function SplitHandle({
  height,
  onResize,
  label,
}: {
  height: number;
  onResize: (height: number) => void;
  label: string;
}): ReactNode {
  const start = useRef<{ y: number; height: number } | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  // 监听器跟着 dragging 走：拖拽中卸载时 effect 的清理会摘掉，不会泄漏到 window。
  useEffect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent): void => {
      if (start.current === undefined) return;
      onResize(dockHeightAt(start.current.height, start.current.y, event.clientY, window.innerHeight));
    };
    const stop = (): void => {
      start.current = undefined;
      setDragging(false);
    };
    window.addEventListener("pointermove", move);
    for (const name of ["pointerup", "pointercancel"] as const) window.addEventListener(name, stop);
    return () => {
      window.removeEventListener("pointermove", move);
      for (const name of ["pointerup", "pointercancel"] as const) window.removeEventListener(name, stop);
    };
  }, [dragging, onResize]);
  return (
    <div
      className="cc-split"
      data-dragging={dragging ? "true" : "false"}
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuenow={height}
      aria-valuemin={DOCK_MIN}
      aria-valuemax={dockCeiling(viewportHeight())}
      tabIndex={0}
      onDoubleClick={() => onResize(DOCK_DEFAULT)}
      onKeyDown={(event) => {
        if (event.key === "ArrowUp") {
          event.preventDefault();
          onResize(dockHeightAt(height, 0, -20, viewportHeight()));
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          onResize(dockHeightAt(height, 0, 20, viewportHeight()));
        }
      }}
      onPointerDown={(event) => {
        event.preventDefault();
        start.current = { y: event.clientY, height };
        setDragging(true);
      }}
    />
  );
}
