/**
 * 面板外壳的小部件：图标、列表与详情之间的可拖拽分隔线。
 *
 * 图标用内联 SVG（`currentColor`，跟随宿主的文本色），不引入图标依赖。
 */
import { useCallback, useRef, useState } from "react";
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
  const move = useCallback(
    (event: PointerEvent) => {
      if (start.current === undefined) return;
      // 往上拖（dy 为负）详情变高。
      const next = start.current.height - (event.clientY - start.current.y);
      const ceiling = Math.max(DOCK_MIN, Math.round(window.innerHeight * 0.7));
      onResize(Math.min(ceiling, Math.max(DOCK_MIN, next)));
    },
    [onResize],
  );
  const stop = useCallback(() => {
    start.current = undefined;
    setDragging(false);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", stop);
  }, [move]);
  return (
    <div
      className="cc-split"
      data-dragging={dragging ? "true" : "false"}
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuenow={height}
      onDoubleClick={() => onResize(DOCK_DEFAULT)}
      onPointerDown={(event) => {
        event.preventDefault();
        start.current = { y: event.clientY, height };
        setDragging(true);
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", stop);
      }}
    />
  );
}
