import {
	createContext,
	type ReactNode,
	type RefObject,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useT } from "../../i18n";
import { clearInfoToasts } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { readRailWidth, useHorizontalResize, writeRailWidth } from "../sidebar-prefs";
import "./workbench-shell.css";

export const RIGHT_SIDE_WIDTH_KEY = "drone.v2.rightSideWidth";
export const DEFAULT_RIGHT_SIDE_WIDTH = 340;
export const MIN_RIGHT_SIDE_WIDTH = 240;
export const MAX_RIGHT_SIDE_WIDTH = 720;
const MIN_MAIN_WIDTH = 340;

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

function useRightSideResize(shellWidth: number) {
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

interface ConfirmHostContextValue {
	host: HTMLElement | null;
	register: (el: HTMLElement) => () => void;
}

const ConfirmHostContext = createContext<ConfirmHostContextValue | null>(null);

/** 为 ConfirmLayer 提供主卡片挂载宿主：存在 WorkbenchShell 时挂载到 .v2-shell-main，否则回退到 .v2-stage。 */
export function ConfirmHostProvider({ children }: { children: ReactNode }) {
	const [host, setHost] = useState<HTMLElement | null>(null);
	const register = useCallback((el: HTMLElement) => {
		setHost(el);
		return () => setHost((prev) => (prev === el ? null : prev));
	}, []);
	const value = useMemo(() => ({ host, register }), [host, register]);
	return <ConfirmHostContext.Provider value={value}>{children}</ConfirmHostContext.Provider>;
}

export function useConfirmHost(): HTMLElement | null {
	return useContext(ConfirmHostContext)?.host ?? null;
}

/** 移动端 / 窄屏右栏自动折起与覆盖抽屉断点（px）。 */
export const SHELL_MOBILE_BREAKPOINT = 767;
/** 窄桌面左右栏互斥断点（px）：窗口或外壳窄于此宽时，展开一侧自动收起另一侧，始终同平面最多两栏。 */
export const SHELL_MUTUAL_RAIL_BREAKPOINT = 1040;
/** 窄窗默认收起断点（px）：仅影响非受控右栏初次挂载是否默认展开；桌面端始终同图层挤压排版。 */
export const SHELL_COMPACT_BREAKPOINT = 1040;
/** 含内分栏的三栏页面窄窗默认收起断点（px）。 */
export const SHELL_THREE_COL_COMPACT_BREAKPOINT = 1140;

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

/** 纯图标三点三线开关按钮（无文字），用于展开或收起右侧边栏。 */
export function SideToggleButton({
	open,
	onClick,
	label,
}: {
	open: boolean;
	onClick: () => void;
	label?: string;
}) {
	const t = useT();
	const title = label ?? (open ? t("message.v2.panel.close") : t("message.v2.panel.show"));
	return (
		<button
			type="button"
			className={`v2-shell-toggle${open ? " is-open" : ""}`}
			onClick={onClick}
			title={title}
			aria-label={title}
			aria-expanded={open}
			data-testid="v2-side-toggle"
		>
			<svg
				width="15"
				height="15"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="2"
				strokeLinecap="round"
				aria-hidden="true"
			>
				{[7, 12, 17].map((y) => (
					<g key={y}>
						<circle cx="5" cy={y} r="1.2" fill="currentColor" stroke="none" />
						<line x1="9.5" y1={y} x2="19.5" y2={y} />
					</g>
				))}
			</svg>
		</button>
	);
}

function resolveShellBreakpoint(el: HTMLDivElement | null, compactBreakpoint?: number): number {
	if (compactBreakpoint !== undefined) return compactBreakpoint;
	return el?.querySelector(".v2-rail-resizable")
		? SHELL_THREE_COL_COMPACT_BREAKPOINT
		: SHELL_COMPACT_BREAKPOINT;
}

/** 监听外壳实际宽度以动态钳制右栏最大宽度，并在初次挂载时判定宽/窄窗默认态。 */
function useShellMetrics(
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

export interface WorkbenchShellProps {
	children: ReactNode;
	/** 主卡片顶栏左侧内容；当提供 side 时，右侧自动放置纯图标开关按钮。 */
	header?: ReactNode;
	/** 右侧边栏正文；不传则只渲染统一圆角主卡片。 */
	side?: ReactNode;
	/** 右侧边栏标题行左侧内容（页签或标题）；右侧自动附带关闭按钮。 */
	sideHeader?: ReactNode;
	/** 右侧边栏无障碍名称。 */
	sideLabel?: string;
	/** 受控展开状态；不传则宽屏默认展开、窄窗默认收起（手动展开后随缩放保持打开）。 */
	sideOpen?: boolean;
	onSideOpenChange?: (open: boolean) => void;
	defaultSideOpen?: boolean;
	/** 自定义紧凑态断点（px）；未传时单栏页 980px，含内分栏的三栏页 1140px。 */
	compactBreakpoint?: number;
	testId?: string;
	className?: string;
}

function isNarrowMobileShell(el: HTMLDivElement | null): boolean {
	if (el?.closest(".v2-canvas.is-mobile")) return true;
	const width =
		el && el.clientWidth > 0 ? el.clientWidth : typeof window !== "undefined" ? window.innerWidth : 0;
	return width > 0 && width <= SHELL_MOBILE_BREAKPOINT;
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
	// 右栏不经开关点击而展开（受控右栏如文献阅读器进入阅读态）或宽窗缩到窄窗：与开关同语义，收起左导航
	useEffect(() => {
		if (open && isMutualRailWidth(shellWidth)) collapseLeftNavIfOpen();
	}, [open, shellWidth]);
}

function useShellSideOpen(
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

/**
 * V2 统一主页面外壳：中间主框为 14px 圆角细边框卡片，右侧栏同款圆角卡片；
 * 桌面端全尺寸同图层内嵌并排挤压重排，右侧栏上限按容器宽动态钳制并常驻拖拽调宽。
 */
export function WorkbenchShell({
	children,
	header,
	side,
	sideHeader,
	sideLabel,
	sideOpen,
	onSideOpenChange,
	defaultSideOpen,
	compactBreakpoint,
	testId,
	className = "",
}: WorkbenchShellProps) {
	const t = useT();
	const shellRef = useRef<HTMLDivElement>(null);
	const mainRef = useRef<HTMLDivElement>(null);
	const confirmHostCtx = useContext(ConfirmHostContext);
	useLayoutEffect(() => {
		const el = mainRef.current;
		return el && confirmHostCtx ? confirmHostCtx.register(el) : undefined;
	}, [confirmHostCtx]);
	const { compact, shellWidth } = useShellMetrics(shellRef, compactBreakpoint);
	const sideResize = useRightSideResize(shellWidth);
	const widthArg = shellWidth > 0 ? shellWidth : undefined;
	const effectiveMaxSide = maxRightSideWidth(widthArg);
	const effectiveSideWidth = clampRightSideWidth(sideResize.width, widthArg);
	const { open, setOpen } = useShellSideOpen(
		shellRef,
		compact,
		compactBreakpoint,
		sideOpen,
		defaultSideOpen,
		onSideOpenChange,
		shellWidth,
	);

	const hasSide = side !== undefined && side !== null;
	const showHeader = header !== undefined && header !== null;

	return (
		<div
			ref={shellRef}
			className={`v2-shell${compact ? " is-compact" : ""}${hasSide ? " has-side" : ""}${open ? " is-side-open" : ""}${showHeader ? "" : " is-headless"}${className ? ` ${className}` : ""}`}
			data-testid={testId}
			data-shell-mode={compact ? "compact" : "wide"}
		>
			{hasSide && (
				<div className="v2-shell-top-right" data-testid="v2-shell-top-right">
					<SideToggleButton open={open} onClick={() => setOpen(!open)} />
				</div>
			)}
			<div ref={mainRef} className="v2-shell-main" data-confirm-host="true">
				{showHeader && (
					<header className="v2-shell-head">
						<div className="v2-shell-head-main">{header}</div>
					</header>
				)}
				<div className="v2-shell-body">{children}</div>
			</div>
			{hasSide && open && (
				/* biome-ignore lint/a11y/useSemanticElements: interactive drag resizer uses focusable div separator */
				<div
					role="separator"
					aria-orientation="vertical"
					tabIndex={0}
					aria-label={t("message.v2.panel.resizeSide")}
					aria-valuemin={MIN_RIGHT_SIDE_WIDTH}
					aria-valuemax={effectiveMaxSide}
					aria-valuenow={effectiveSideWidth}
					title={t("message.v2.panel.resizeSide")}
					className={`v2-shell-resizer${sideResize.dragging ? " is-dragging" : ""}`}
					data-testid="v2-side-resizer"
					{...sideResize.resizerProps}
				/>
			)}
			{hasSide && open && (
				<aside
					className="v2-shell-aside"
					style={{ width: `${effectiveSideWidth}px` }}
					aria-label={sideLabel ?? t("message.v2.panel.title")}
					data-testid="v2-shell-aside"
					data-mode="embedded"
				>
					{sideHeader && (
						<div className="v2-shell-aside-head">
							<div className="v2-shell-aside-title">{sideHeader}</div>
						</div>
					)}
					<div className="v2-shell-aside-body">{side}</div>
				</aside>
			)}
		</div>
	);
}
