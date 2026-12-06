import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { useDialogLayer } from "./dialog-stack";
import "./editorial-modal.css";

/**
 * EditorialModal：Drone 统一的弹窗卡片模板（Quiet Monochrome Research Workbench v2）。
 * 底层基于原生 <dialog closedby="any" | "closerequest" | "none"> + showModal() + Top Layer + ::backdrop。
 * 头部 = 32px 引导标记 + 15/600 标题（可带状态胶囊）+ 副标题 + 关闭；正文；
 * 底部 = 左侧等宽提示（默认「ESC 关闭」）+ 右侧 32px 按钮（actions，或自定义 footer）。
 */
export type ModalTone = "default" | "ok" | "warn" | "err" | "working";
export type ModalSize = "sm" | "md" | "lg";
export type ModalActionVariant = "primary" | "secondary" | "destructive";

export interface EditorialModalAction {
	label: string;
	variant?: ModalActionVariant;
	disabled?: boolean;
	/** 打开时默认聚焦（确认类弹窗给安全或主按钮） */
	autoFocus?: boolean;
	type?: "button" | "submit";
	testId?: string;
	onClick: () => void;
}

export interface EditorialModalProps {
	open: boolean;
	/** 不传 = 不可关闭（无 ×、Esc 与点遮罩无效），用于必须作答的弹窗 */
	onClose?: () => void;
	title: ReactNode;
	subtitle?: ReactNode;
	tone?: ModalTone;
	showTopAccentBar?: boolean;
	badgeText?: string;
	leadingMark?: ReactNode;
	size?: ModalSize;
	/** 底部左侧等宽提示；默认「ESC 关闭」（可关闭时），传空串隐藏 */
	footerHint?: string;
	actions?: EditorialModalAction[];
	/** 自定义底部右侧内容；与 actions 同时给时排在 actions 之前 */
	footer?: ReactNode;
	closeOnBackdropClick?: boolean;
	role?: "dialog" | "alertdialog";
	testId?: string;
	className?: string;
	/** 吞掉卡片内的回车（不可逆确认防误触） */
	blockEnter?: boolean;
	/** 包成 form：回车 / submit 按钮触发 onSubmit（输入类弹窗） */
	onSubmit?: () => void;
	children?: ReactNode;
}

const FOCUSABLE =
	'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function DefaultBotanicalMark() {
	return (
		<svg
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M12 20V10" />
			<path d="M12 14c-3-1-5-3-5-6 3 0 5 2 5 6Z" />
			<path d="M12 12c3-1 5-3 5-6-3 0-5 2-5 6Z" />
		</svg>
	);
}

function CloseGlyph() {
	return (
		<svg
			width="14"
			height="14"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			aria-hidden="true"
		>
			<line x1="18" y1="6" x2="6" y2="18" />
			<line x1="6" y1="6" x2="18" y2="18" />
		</svg>
	);
}

function ModalHeader(props: {
	titleId: string;
	title: ReactNode;
	subtitle?: ReactNode;
	tone: ModalTone;
	badgeText?: string;
	leadingMark?: ReactNode;
	onClose?: () => void;
}) {
	const t = useT();
	return (
		<div className="em-header">
			<div className="em-heading">
				<div className={`em-mark em-tone-${props.tone}`}>{props.leadingMark ?? <DefaultBotanicalMark />}</div>
				<div className="em-titles">
					<div className="em-title-row">
						<h2 id={props.titleId} className="em-title">
							{props.title}
						</h2>
						{props.badgeText && <span className={`em-badge em-tone-${props.tone}`}>{props.badgeText}</span>}
					</div>
					{props.subtitle && <p className="em-subtitle">{props.subtitle}</p>}
				</div>
			</div>
			{props.onClose && (
				<button
					type="button"
					className="em-close"
					onClick={props.onClose}
					aria-label={t("workbench.modal.close")}
				>
					<CloseGlyph />
				</button>
			)}
		</div>
	);
}

function ModalFooter({
	hint,
	actions,
	footer,
}: {
	hint: string;
	actions: EditorialModalAction[];
	footer?: ReactNode;
}) {
	if (!hint && actions.length === 0 && !footer) return null;
	return (
		<div className="em-footer">
			{hint ? <div className="em-hint">{hint}</div> : <span />}
			<div className="em-actions">
				{footer}
				{actions.map((action) => (
					<button
						key={action.label}
						type={action.type ?? "button"}
						disabled={action.disabled}
						data-autofocus={action.autoFocus ? "" : undefined}
						data-testid={action.testId}
						onClick={action.type === "submit" ? undefined : action.onClick}
						className={`em-btn em-btn-${action.variant ?? "secondary"}`}
					>
						{action.label}
					</button>
				))}
			</div>
		</div>
	);
}

/** 同步原生 <dialog> 的 showModal() 生命周期与初始焦点定位（兼容 jsdom 无 showModal） */
function useNativeModalSync(dialogRef: React.RefObject<HTMLDialogElement | null>) {
	useEffect(() => {
		const el = dialogRef.current;
		if (!el) return;
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		if (!el.open) {
			if (typeof el.showModal === "function") el.showModal();
			else el.setAttribute("open", "");
		}
		if (!el.contains(document.activeElement)) {
			(
				el.querySelector<HTMLElement>("[data-autofocus]") ?? el.querySelector<HTMLElement>(FOCUSABLE)
			)?.focus();
		}
		return () => {
			if (el.open && typeof el.close === "function") el.close();
			else el.removeAttribute("open");
			if (previous?.isConnected) previous.focus();
		};
	}, [dialogRef]);
}

export function EditorialModal(props: EditorialModalProps) {
	return props.open ? <OpenModal {...props} /> : null;
}

function OpenModal({
	onClose,
	tone = "default",
	showTopAccentBar = false,
	size = "md",
	footerHint,
	actions = [],
	closeOnBackdropClick = true,
	role = "dialog",
	blockEnter = false,
	className,
	...rest
}: EditorialModalProps) {
	const t = useT();
	const titleId = useId();
	const dialogRef = useRef<HTMLDialogElement | null>(null);
	const closedRef = useRef(false);
	const requestClose = onClose
		? () => {
				if (closedRef.current) return;
				closedRef.current = true;
				onClose();
			}
		: undefined;
	const layer = useDialogLayer(requestClose);
	useNativeModalSync(dialogRef);

	const closedby = !requestClose ? "none" : closeOnBackdropClick ? "any" : "closerequest";
	const hint = footerHint ?? (requestClose ? t("workbench.modal.escHint") : "");

	const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
		if (blockEnter && event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
		}
	};

	const inner = (
		<>
			{showTopAccentBar && tone !== "default" && (
				<div className={`em-accent em-tone-${tone}`} aria-hidden="true" />
			)}
			<ModalHeader
				titleId={titleId}
				tone={tone}
				onClose={requestClose}
				title={rest.title}
				subtitle={rest.subtitle}
				badgeText={rest.badgeText}
				leadingMark={rest.leadingMark}
			/>
			{rest.children !== undefined && <div className="em-body">{rest.children}</div>}
			<ModalFooter hint={hint} actions={actions} footer={rest.footer} />
		</>
	);

	const dialogEl = (
		<dialog
			ref={dialogRef}
			closedby={closedby}
			role={role === "alertdialog" ? "alertdialog" : undefined}
			aria-labelledby={titleId}
			data-testid={rest.testId}
			data-tone={tone}
			hidden={!layer.isTop}
			inert={!layer.isTop}
			className={`em-dialog em-card em-size-${size}${className ? ` ${className}` : ""}`}
			onKeyDown={onKeyDown}
			onCancel={(event) => {
				if (!requestClose) {
					event.preventDefault();
					return;
				}
				event.preventDefault();
				requestClose();
			}}
			onClose={() => {
				if (requestClose) requestClose();
			}}
		>
			{rest.onSubmit ? (
				<form
					className="em-form"
					onSubmit={(event) => {
						event.preventDefault();
						rest.onSubmit?.();
					}}
				>
					{inner}
				</form>
			) : (
				inner
			)}
		</dialog>
	);

	return typeof document !== "undefined" ? createPortal(dialogEl, document.body) : dialogEl;
}
