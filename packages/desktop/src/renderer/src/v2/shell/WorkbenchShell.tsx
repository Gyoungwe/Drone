import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useT } from "../../i18n";
import {
	clampRightSideWidth,
	DEFAULT_RIGHT_SIDE_WIDTH,
	MAX_RIGHT_SIDE_WIDTH,
	MIN_RIGHT_SIDE_WIDTH,
	maxRightSideWidth,
	RIGHT_SIDE_WIDTH_KEY,
	SHELL_COMPACT_BREAKPOINT,
	SHELL_MOBILE_BREAKPOINT,
	SHELL_MUTUAL_RAIL_BREAKPOINT,
	SHELL_THREE_COL_COMPACT_BREAKPOINT,
	useRightSideResize,
	useShellMetrics,
	useShellSideOpen,
} from "./use-shell-layout";
import "./workbench-shell.css";

export {
	clampRightSideWidth,
	DEFAULT_RIGHT_SIDE_WIDTH,
	MAX_RIGHT_SIDE_WIDTH,
	MIN_RIGHT_SIDE_WIDTH,
	maxRightSideWidth,
	RIGHT_SIDE_WIDTH_KEY,
	SHELL_COMPACT_BREAKPOINT,
	SHELL_MOBILE_BREAKPOINT,
	SHELL_MUTUAL_RAIL_BREAKPOINT,
	SHELL_THREE_COL_COMPACT_BREAKPOINT,
};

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

/** 纯图标三点三线开关按钮（无文字），用于展开或收起右侧边栏。 */
function SideToggleButton({ open, onClick, label }: { open: boolean; onClick: () => void; label?: string }) {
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
