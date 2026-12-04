import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { CloseIcon } from "../../components/icons";
import { useT } from "../../i18n";
import "./workbench-shell.css";

/** 窄屏断点（px）：低于此宽度时右侧栏从嵌入式（352px）自动切换为浮在主框上的抽屉。 */
export const SHELL_COMPACT_BREAKPOINT = 1024;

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
			aria-pressed={open}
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

/** 根据容器宽度自动判定宽屏嵌入式 / 窄屏浮层抽屉（无手动切换按钮）。 */
export function useShellCompact(ref: RefObject<HTMLDivElement | null>): boolean {
	const [compact, setCompact] = useState(
		() =>
			typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < SHELL_COMPACT_BREAKPOINT,
	);
	useEffect(() => {
		const el = ref.current;
		const update = (width: number) => {
			if (width > 0) setCompact(width < SHELL_COMPACT_BREAKPOINT);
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
	}, [ref]);
	return compact;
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
	testId?: string;
	className?: string;
}

/**
 * V2 统一主页面外壳：中间主框为 14px 圆角细边框卡片（8px 外间距），右侧栏同款圆角卡片；
 * 宽屏嵌入右侧（352px），窄屏自动浮在主框上作为无蒙层抽屉。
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
	testId,
	className = "",
}: WorkbenchShellProps) {
	const t = useT();
	const shellRef = useRef<HTMLDivElement>(null);
	const compact = useShellCompact(shellRef);
	const controlled = sideOpen !== undefined;
	const [internalOpen, setInternalOpen] = useState(() => defaultSideOpen ?? !compact);
	useEffect(() => {
		if (!controlled) setInternalOpen(!compact);
	}, [compact, controlled]);

	const open = controlled ? sideOpen : internalOpen;
	const setOpen = (next: boolean) => {
		if (!controlled) setInternalOpen(next);
		onSideOpenChange?.(next);
	};

	const hasSide = side !== undefined && side !== null;
	const showHeader = header !== undefined || hasSide;

	return (
		<div
			ref={shellRef}
			className={`v2-shell${compact ? " is-compact" : ""}${className ? ` ${className}` : ""}`}
			data-testid={testId}
			data-shell-mode={compact ? "compact" : "wide"}
		>
			<div className="v2-shell-main">
				{showHeader && (
					<header className="v2-shell-head">
						<div className="v2-shell-head-main">{header}</div>
						{hasSide && <SideToggleButton open={open} onClick={() => setOpen(!open)} />}
					</header>
				)}
				<div className="v2-shell-body">{children}</div>
			</div>
			{hasSide && open && (
				<aside
					className={`v2-shell-aside${compact ? " is-drawer" : ""}`}
					aria-label={sideLabel ?? t("message.v2.panel.title")}
					data-testid="v2-shell-aside"
					data-mode={compact ? "drawer" : "embedded"}
				>
					<div className="v2-shell-aside-head">
						<div className="v2-shell-aside-title">{sideHeader}</div>
						<button
							type="button"
							className="v2-shell-close"
							onClick={() => setOpen(false)}
							aria-label={t("message.v2.panel.close")}
							title={t("message.v2.panel.close")}
						>
							<CloseIcon />
						</button>
					</div>
					<div className="v2-shell-aside-body">{side}</div>
				</aside>
			)}
		</div>
	);
}
