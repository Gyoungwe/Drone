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
import { useHorizontalResize } from "../sidebar-prefs";
import "./workbench-shell.css";

export const RIGHT_SIDE_WIDTH_KEY = "drone.v2.rightSideWidth";
export const DEFAULT_RIGHT_SIDE_WIDTH = 352;
export const MIN_RIGHT_SIDE_WIDTH = 260;
export const MAX_RIGHT_SIDE_WIDTH = 720;

export function maxRightSideWidth(shellWidth?: number): number {
	const w = shellWidth ?? (typeof window !== "undefined" ? window.innerWidth : 0);
	if (w <= 0) return MAX_RIGHT_SIDE_WIDTH;
	return Math.max(MIN_RIGHT_SIDE_WIDTH, Math.min(MAX_RIGHT_SIDE_WIDTH, Math.floor(w * 0.4)));
}

export function clampRightSideWidth(width: number, shellWidth?: number): number {
	if (!Number.isFinite(width)) return DEFAULT_RIGHT_SIDE_WIDTH;
	return Math.round(Math.max(MIN_RIGHT_SIDE_WIDTH, Math.min(width, maxRightSideWidth(shellWidth))));
}

function readRightSideWidth(): number {
	try {
		const raw = typeof localStorage !== "undefined" ? localStorage.getItem(RIGHT_SIDE_WIDTH_KEY) : null;
		if (raw !== null) {
			const parsed = Number(raw);
			if (Number.isFinite(parsed) && parsed > 0) return clampRightSideWidth(parsed);
		}
	} catch {
		// 存储不可用时使用默认宽度
	}
	return clampRightSideWidth(DEFAULT_RIGHT_SIDE_WIDTH);
}

function writeRightSideWidth(width: number): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(RIGHT_SIDE_WIDTH_KEY, String(clampRightSideWidth(width)));
		}
	} catch {
		// 存储不可用：仅本次会话生效
	}
}

function useRightSideResize(shellWidth: number) {
	const clamp = useCallback(
		(width: number) => clampRightSideWidth(width, shellWidth > 0 ? shellWidth : undefined),
		[shellWidth],
	);
	return useHorizontalResize({
		direction: "left-edge",
		defaultWidth: DEFAULT_RIGHT_SIDE_WIDTH,
		readInitial: readRightSideWidth,
		clamp,
		persist: writeRightSideWidth,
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

/** 窄屏断点（px）：低于此宽度时右侧栏从嵌入式自动切换为浮在主框上的抽屉。 */
export const SHELL_COMPACT_BREAKPOINT = 980;
/** 含内分栏的三栏页面窄屏断点（px），避免非全屏下中栏被夹窄。 */
export const SHELL_THREE_COL_COMPACT_BREAKPOINT = 1140;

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
				<circle cx="5" cy="7" r="1.2" fill="currentColor" stroke="none" />
				<line x1="9.5" y1="7" x2="19.5" y2="7" />
				<circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" />
				<line x1="9.5" y1="12" x2="19.5" y2="12" />
				<circle cx="5" cy="17" r="1.2" fill="currentColor" stroke="none" />
				<line x1="9.5" y1="17" x2="19.5" y2="17" />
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

/** 根据容器宽度自动判定宽屏嵌入式 / 窄屏浮层抽屉，并同步上报容器宽度用于右栏比例上限。 */
function useShellMetrics(
	ref: RefObject<HTMLDivElement | null>,
	compactBreakpoint?: number,
): { compact: boolean; shellWidth: number; fromResize: boolean } {
	const [metrics, setMetrics] = useState(() => {
		const bp = compactBreakpoint ?? SHELL_COMPACT_BREAKPOINT;
		const initialCompact = typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < bp;
		return { compact: initialCompact, shellWidth: 0, fromResize: false };
	});
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || el.clientWidth <= 0) return;
		const width = el.clientWidth;
		const nextCompact = width < resolveShellBreakpoint(el, compactBreakpoint);
		setMetrics({ compact: nextCompact, shellWidth: width, fromResize: false });
	}, [compactBreakpoint, ref]);
	useEffect(() => {
		const el = ref.current;
		const update = (width: number) => {
			if (width <= 0) return;
			const nextCompact = width < resolveShellBreakpoint(el, compactBreakpoint);
			setMetrics((prev) =>
				prev.compact === nextCompact && prev.shellWidth === width
					? prev
					: { compact: nextCompact, shellWidth: width, fromResize: true },
			);
		};
		if (el && typeof ResizeObserver !== "undefined") {
			const observer = new ResizeObserver((entries) => {
				const width = entries[0]?.contentRect.width ?? el.clientWidth;
				update(width);
			});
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
	/** 受控展开状态；不传则宽屏默认展开、窄屏默认收起。 */
	sideOpen?: boolean;
	onSideOpenChange?: (open: boolean) => void;
	defaultSideOpen?: boolean;
	/** 自定义紧凑态断点（px）；未传时单栏页 980px，含内分栏的三栏页 1140px。 */
	compactBreakpoint?: number;
	testId?: string;
	className?: string;
}

function useShellSideOpen(
	compact: boolean,
	fromResize: boolean,
	sideOpen: boolean | undefined,
	defaultSideOpen: boolean | undefined,
	onSideOpenChange: ((open: boolean) => void) | undefined,
) {
	const controlled = sideOpen !== undefined;
	const [internalOpen, setInternalOpen] = useState(() => defaultSideOpen ?? !compact);
	const prevCompactRef = useRef(compact);
	const onSideOpenChangeRef = useRef(onSideOpenChange);
	onSideOpenChangeRef.current = onSideOpenChange;
	useEffect(() => {
		const prevCompact = prevCompactRef.current;
		prevCompactRef.current = compact;
		if (!prevCompact && compact && fromResize) {
			setInternalOpen(false);
			onSideOpenChangeRef.current?.(false);
			return;
		}
		if (!controlled) setInternalOpen(!compact);
	}, [compact, controlled, fromResize]);
	const open = controlled ? sideOpen : internalOpen;
	const setOpen = (next: boolean) => {
		if (!controlled) setInternalOpen(next);
		onSideOpenChange?.(next);
	};
	return { open, setOpen };
}

/**
 * V2 统一主页面外壳：中间主框为 14px 圆角细边框卡片，右侧栏同款圆角卡片；
 * 宽屏嵌入右侧（上限 40% 容器宽），窄屏自动浮在主框上作为无蒙层抽屉。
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
		if (!el || !confirmHostCtx) return;
		return confirmHostCtx.register(el);
	}, [confirmHostCtx]);
	const { compact, shellWidth, fromResize } = useShellMetrics(shellRef, compactBreakpoint);
	const sideResize = useRightSideResize(shellWidth);
	const effectiveMaxSide = maxRightSideWidth(shellWidth > 0 ? shellWidth : undefined);
	const effectiveSideWidth = clampRightSideWidth(sideResize.width, shellWidth > 0 ? shellWidth : undefined);
	const { open, setOpen } = useShellSideOpen(
		compact,
		fromResize,
		sideOpen,
		defaultSideOpen,
		onSideOpenChange,
	);

	const hasSide = side !== undefined && side !== null;
	const showHeader = header !== undefined || hasSide;

	return (
		<div
			ref={shellRef}
			className={`v2-shell${compact ? " is-compact" : ""}${hasSide ? " has-side" : ""}${open ? " is-side-open" : ""}${className ? ` ${className}` : ""}`}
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
			{hasSide && open && !compact && (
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
					className={`v2-shell-aside${compact ? " is-drawer" : ""}`}
					style={!compact ? { width: `${effectiveSideWidth}px` } : undefined}
					aria-label={sideLabel ?? t("message.v2.panel.title")}
					data-testid="v2-shell-aside"
					data-mode={compact ? "drawer" : "embedded"}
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
