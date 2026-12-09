import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { clearInfoToasts } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { readRailWidth, useHorizontalResize, writeRailWidth } from "../sidebar-prefs";

export const RIGHT_SIDE_WIDTH_KEY = "drone.v2.rightSideWidth";
export const DEFAULT_RIGHT_SIDE_WIDTH = 240;
export const MIN_RIGHT_SIDE_WIDTH = 240;
export const MAX_RIGHT_SIDE_WIDTH = 720;
const MIN_MAIN_WIDTH = 340;

/** 移动端 / 窄屏右栏自动折起与覆盖抽屉断点（px）。 */
export const SHELL_MOBILE_BREAKPOINT = 767;
/** 窄桌面左右栏互斥断点（px）：窗口或外壳窄于此宽时，展开一侧自动收起另一侧，始终同平面最多两栏。 */
export const SHELL_MUTUAL_RAIL_BREAKPOINT = 1040;
/** 窄窗默认收起断点（px）：仅影响非受控右栏初次挂载是否默认展开；桌面端始终同图层挤压排版。 */
export const SHELL_COMPACT_BREAKPOINT = 1040;
/** 含内分栏的三栏页面窄窗默认收起断点（px）。 */
export const SHELL_THREE_COL_COMPACT_BREAKPOINT = 1140;

export function maxRightSideWidth(shellWidth?: number): number {
	const w = shellWidth ?? (typeof window !== "undefined" ? window.innerWidth : 0);
	if (w <= 0) return MAX_RIGHT_SIDE_WIDTH;
	return Math.max(
		MIN_RIGHT_SIDE_WIDTH,
		Math.min(MAX_RIGHT_SIDE_WIDTH, Math.floor(w * 0.44), w - MIN_MAIN_WIDTH),
	);
}

export function clampRightSideWidth(width: number, shellWidth?: number): number {
	if (!Number.isFinite(width)) return clampRightSideWidth(DEFAULT_RIGHT_SIDE_WIDTH, shellWidth);
	return Math.round(Math.max(MIN_RIGHT_SIDE_WIDTH, Math.min(width, maxRightSideWidth(shellWidth))));
}

const readInitialRightWidth = () =>
	readRailWidth(RIGHT_SIDE_WIDTH_KEY, DEFAULT_RIGHT_SIDE_WIDTH, clampRightSideWidth);
const persistRightWidth = (w: number) => writeRailWidth(RIGHT_SIDE_WIDTH_KEY, clampRightSideWidth(w));

export function useRightSideResize(shellWidth: number) {
	const clamp = useCallback(
		(w: number) => clampRightSideWidth(w, shellWidth > 0 ? shellWidth : undefined),
		[shellWidth],
	);
	return useHorizontalResize({
		direction: "left-edge",
		defaultWidth: DEFAULT_RIGHT_SIDE_WIDTH,
		readInitial: readInitialRightWidth,
		clamp,
		persist: persistRightWidth,
		reclampOnWindowResize: true,
	});
}

function isMutualRailWidth(shellWidth: number): boolean {
	const vw = typeof window !== "undefined" ? window.innerWidth : 0;
	if (vw > 0 && vw <= SHELL_MOBILE_BREAKPOINT) return false;
	if (vw > 0 && vw < SHELL_MUTUAL_RAIL_BREAKPOINT) return true;
	return shellWidth > 0 && shellWidth < SHELL_MUTUAL_RAIL_BREAKPOINT;
}

function collapseLeftNavIfOpen(): void {
	if (typeof document === "undefined") return;
	const nav = document.querySelector<HTMLElement>('[data-testid="workbench-nav"]');
	if (nav?.dataset.collapsed === "false") {
		nav.querySelector<HTMLButtonElement>('[data-testid="workbench-nav-collapse"]')?.click();
	}
}

function resolveShellBreakpoint(el: HTMLDivElement | null, compactBreakpoint?: number): number {
	if (compactBreakpoint !== undefined) return compactBreakpoint;
	return el?.querySelector(".v2-rail-resizable")
		? SHELL_THREE_COL_COMPACT_BREAKPOINT
		: SHELL_COMPACT_BREAKPOINT;
}

function isNarrowMobileShell(el: HTMLDivElement | null): boolean {
	if (el?.closest(".v2-canvas.is-mobile")) return true;
	const width =
		el && el.clientWidth > 0 ? el.clientWidth : typeof window !== "undefined" ? window.innerWidth : 0;
	return width > 0 && width <= SHELL_MOBILE_BREAKPOINT;
}

/** 监听外壳实际宽度以动态钳制右栏最大宽度，并在初次挂载时判定宽/窄窗默认态。 */
export function useShellMetrics(
	ref: RefObject<HTMLDivElement | null>,
	compactBreakpoint?: number,
): { compact: boolean; shellWidth: number } {
	const [metrics, setMetrics] = useState(() => {
		const bp = compactBreakpoint ?? SHELL_COMPACT_BREAKPOINT;
		const initialCompact = typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < bp;
		return { compact: initialCompact, shellWidth: 0 };
	});
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || el.clientWidth <= 0) return;
		setMetrics({
			compact: el.clientWidth < resolveShellBreakpoint(el, compactBreakpoint),
			shellWidth: el.clientWidth,
		});
	}, [compactBreakpoint, ref]);
	useEffect(() => {
		const el = ref.current;
		const update = (width: number) => {
			if (width <= 0) return;
			const nextCompact = width < resolveShellBreakpoint(el, compactBreakpoint);
			setMetrics((prev) =>
				prev.compact === nextCompact && prev.shellWidth === width
					? prev
					: { compact: nextCompact, shellWidth: width },
			);
		};
		if (el && typeof ResizeObserver !== "undefined") {
			const observer = new ResizeObserver((entries) =>
				update(entries[0]?.contentRect.width ?? el.clientWidth),
			);
			observer.observe(el);
			return () => observer.disconnect();
		}
		if (typeof window === "undefined") return undefined;
		const onResize = () => update(window.innerWidth);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, [compactBreakpoint, ref]);
	return metrics;
}

function useMutualRailExclusion(open: boolean, setOpen: (next: boolean) => void, shellWidth: number): void {
	const stateRef = useRef({ open, setOpen, shellWidth });
	stateRef.current = { open, setOpen, shellWidth };
	const view = useUiStore((s) => s.view);
	const prevViewRef = useRef(view);
	useEffect(() => {
		if (prevViewRef.current === view) return;
		prevViewRef.current = view;
		clearInfoToasts();
	}, [view]);
	useEffect(() => {
		if (typeof document === "undefined" || typeof MutationObserver === "undefined") return undefined;
		const nav = document.querySelector<HTMLElement>('[data-testid="workbench-nav"]');
		if (!nav) return undefined;
		const observer = new MutationObserver((records) => {
			const expanded = records.some((r) => r.oldValue === "true") && nav.dataset.collapsed === "false";
			const cur = stateRef.current;
			if (expanded && cur.open && isMutualRailWidth(cur.shellWidth)) cur.setOpen(false);
		});
		observer.observe(nav, { attributes: true, attributeFilter: ["data-collapsed"], attributeOldValue: true });
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		if (open && isMutualRailWidth(shellWidth)) collapseLeftNavIfOpen();
	}, [open, shellWidth]);
}

export function useShellSideOpen(
	shellRef: RefObject<HTMLDivElement | null>,
	compact: boolean,
	compactBreakpoint: number | undefined,
	sideOpen: boolean | undefined,
	defaultSideOpen: boolean | undefined,
	onSideOpenChange: ((open: boolean) => void) | undefined,
	shellWidth: number,
) {
	const controlled = sideOpen !== undefined;
	const [internalOpen, setInternalOpen] = useState(() =>
		isNarrowMobileShell(null) ? false : (defaultSideOpen ?? !compact),
	);
	useLayoutEffect(() => {
		const el = shellRef.current;
		if (controlled || !el) return;
		if (isNarrowMobileShell(el)) return setInternalOpen(false);
		if (defaultSideOpen === undefined && el.clientWidth > 0) {
			setInternalOpen(el.clientWidth >= resolveShellBreakpoint(el, compactBreakpoint));
		}
	}, [compactBreakpoint, controlled, defaultSideOpen, shellRef]);
	const open = controlled ? sideOpen : internalOpen;
	const setOpen = useCallback(
		(next: boolean) => {
			if (next && isMutualRailWidth(shellWidth)) collapseLeftNavIfOpen();
			if (!controlled) setInternalOpen(next);
			onSideOpenChange?.(next);
		},
		[controlled, onSideOpenChange, shellWidth],
	);
	useMutualRailExclusion(open, setOpen, shellWidth);
	return { open, setOpen };
}
