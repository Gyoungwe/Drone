import { type CSSProperties, type ReactNode, useCallback } from "react";
import { useT } from "../../i18n";
import { readRailWidth, useHorizontalResize, writeRailWidth } from "../sidebar-prefs";
import "../sidebar.css";

export interface ResizableRailProps {
	/** localStorage 键，如 drone.v2.rail.bots */
	storageKey: string;
	defaultWidth: number;
	min: number;
	max: number;
	/** 分隔条的 data-testid */
	testId: string;
	ariaLabel?: string;
	className?: string;
	children: ReactNode;
}

/**
 * 共用内分栏模板：包住一列左栏（Bot / 项目 / 主机 / 设置），右边缘 6px 拖拽热区调宽。
 * 复用 useHorizontalResize（Pointer Capture、方向键 ±16px、Home / 双击恢复默认、localStorage 持久化）；
 * 宽度只经 CSS 变量 --v2-rail-w 在桌面端生效，窄屏（< 768px）退回原有自适应布局。
 */
export function ResizableRail({
	storageKey,
	defaultWidth,
	min,
	max,
	testId,
	ariaLabel,
	className,
	children,
}: ResizableRailProps) {
	const t = useT();
	const clamp = useCallback(
		(width: number) => {
			if (!Number.isFinite(width)) return defaultWidth;
			const vw = typeof window !== "undefined" ? window.innerWidth : 0;
			const effectiveMax = vw > 0 ? Math.max(min, Math.min(max, Math.floor(vw * 0.38))) : max;
			return Math.round(Math.max(min, Math.min(width, effectiveMax)));
		},
		[defaultWidth, max, min],
	);
	const readInitial = useCallback(
		() => readRailWidth(storageKey, defaultWidth, clamp),
		[clamp, defaultWidth, storageKey],
	);
	const persist = useCallback((width: number) => writeRailWidth(storageKey, width), [storageKey]);
	const { width, dragging, resizerProps } = useHorizontalResize({
		direction: "right-edge",
		defaultWidth,
		readInitial,
		clamp,
		persist,
		reclampOnWindowResize: true,
	});
	const label = ariaLabel ?? t("workbench.v2Sidebar.resizeRail");
	return (
		<div
			className={`v2-rail-resizable${dragging ? " is-dragging" : ""}${className ? ` ${className}` : ""}`}
			style={{ "--v2-rail-w": `${width}px`, "--v2-rail-min": `${min}px` } as CSSProperties}
			data-rail-key={storageKey}
		>
			{children}
			{/* biome-ignore lint/a11y/useSemanticElements: interactive drag resizer uses focusable div separator */}
			<div
				role="separator"
				aria-orientation="vertical"
				tabIndex={0}
				aria-label={label}
				aria-valuemin={min}
				aria-valuemax={max}
				aria-valuenow={width}
				title={label}
				className={`v2-rail-resizer${dragging ? " is-dragging" : ""}`}
				data-testid={testId}
				{...resizerProps}
			/>
		</div>
	);
}
