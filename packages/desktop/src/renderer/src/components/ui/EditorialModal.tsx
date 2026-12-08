import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { V2Button } from "../../v2/primitives/V2Button";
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
				{actions.map((action) => {
					const variant = action.variant ?? "secondary";
					return (
						<V2Button
							key={action.label}
							type={action.type ?? "button"}
							variant={variant}
							size="md"
							disabled={action.disabled}
							data-autofocus={action.autoFocus ? "" : undefined}
							data-testid={action.testId}
							onClick={action.type === "submit" ? undefined : action.onClick}
							className={`em-btn em-btn-${variant}`}
						>
							{action.label}
						</V2Button>
					);
				})}
			</div>
		</div>
	);
}

/** 同步原生 <dialog> 的 showModal() 生命周期与初始焦点定位（兼容 jsdom 无 showModal） */
function useNativeModalSync(
	dialogRef: React.RefObject<HTMLDialogElement | null>,
	closingByCleanupRef: React.RefObject<boolean>,
) {
	useEffect(() => {
		const el = dialogRef.current;
		if (!el) return;
		closingByCleanupRef.current = false;
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const childAlreadyFocused = previous !== null && previous !== el && el.contains(previous);
		if (!el.open && el.isConnected) {
			if (typeof el.showModal === "function") el.showModal();
			else el.setAttribute("open", "");
		}
		if (childAlreadyFocused) {
			if (document.activeElement !== previous) previous.focus();
		} else {
			const autoTarget = el.querySelector<HTMLElement>("[data-autofocus]:not([disabled])");
			if (autoTarget) {
				autoTarget.focus();
			} else if (!el.contains(document.activeElement) || document.activeElement === el) {
				el.querySelector<HTMLElement>(FOCUSABLE)?.focus();
			}
		}
		return () => {
			closingByCleanupRef.current = true;
			if (el.open && typeof el.close === "function") el.close();
			else el.removeAttribute("open");
			if (previous?.isConnected) previous.focus();
		};
	}, [dialogRef, closingByCleanupRef]);
}

export function EditorialModal(props: EditorialModalProps) {
	return props.open ? <OpenModal {...props} /> : null;
}

function ModalContent(props: {
	titleId: string;
	tone: ModalTone;
	showTopAccentBar: boolean;
	hint: string;
	actions: EditorialModalAction[];
	requestClose?: () => void;
	rest: Pick<
		EditorialModalProps,
		"title" | "subtitle" | "badgeText" | "leadingMark" | "children" | "footer" | "onSubmit"
	>;
}) {
	const inner = (
		<>
			{props.showTopAccentBar && props.tone !== "default" && (
				<div className={`em-accent em-tone-${props.tone}`} aria-hidden="true" />
			)}
			<ModalHeader
				titleId={props.titleId}
				tone={props.tone}
				onClose={props.requestClose}
				title={props.rest.title}
				subtitle={props.rest.subtitle}
				badgeText={props.rest.badgeText}
				leadingMark={props.rest.leadingMark}
			/>
			{props.rest.children !== undefined && <div className="em-body">{props.rest.children}</div>}
			<ModalFooter hint={props.hint} actions={props.actions} footer={props.rest.footer} />
		</>
	);
	if (!props.rest.onSubmit) return inner;
	return (
		<form
			className="em-form"
			onSubmit={(event) => {
				event.preventDefault();
				props.rest.onSubmit?.();
			}}
		>
			{inner}
		</form>
	);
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
	const closingByCleanupRef = useRef(false);
	const closingRef = useRef(false);
	const requestClose = onClose
		? () => {
				if (closingRef.current) return;
				closingRef.current = true;
				queueMicrotask(() => {
					closingRef.current = false;
				});
				onClose();
			}
		: undefined;
	const layer = useDialogLayer(requestClose);
	useNativeModalSync(dialogRef, closingByCleanupRef);

	const closedby = !requestClose ? "none" : closeOnBackdropClick ? "any" : "closerequest";
	const hint = footerHint ?? (requestClose ? t("workbench.modal.escHint") : "");
	const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
		if (blockEnter && event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
		}
	};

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
				event.preventDefault();
				if (requestClose) requestClose();
			}}
			onClose={(event) => {
				if (closingByCleanupRef.current) return;
				if (typeof event.currentTarget.showModal === "function" && event.currentTarget.open) return;
				if (requestClose) requestClose();
			}}
		>
			<ModalContent
				titleId={titleId}
				tone={tone}
				showTopAccentBar={showTopAccentBar}
				hint={hint}
				actions={actions}
				requestClose={requestClose}
				rest={rest}
			/>
		</dialog>
	);

	return typeof document !== "undefined" ? createPortal(dialogEl, document.body) : dialogEl;
}
