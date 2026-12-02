import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { trapFocusIndex } from "./ActionSurface";
import { useDialogLayer } from "./dialog-stack";

export type ModalDialogTone = "neutral" | "accent" | "warn" | "danger";
export type ModalDialogWidth = "compact" | "standard" | "wide";

const WIDTH: Record<ModalDialogWidth, string> = {
	compact: "w-[min(440px,calc(100vw-2rem))]",
	standard: "w-[min(500px,calc(100vw-2rem))]",
	wide: "w-[min(580px,calc(100vw-2rem))]",
};

const TONE_BAR: Record<ModalDialogTone, string> = {
	neutral: "",
	accent: "before:absolute before:inset-x-0 before:top-0 before:h-[3px] before:bg-ink",
	warn: "before:absolute before:inset-x-0 before:top-0 before:h-[3px] before:bg-warn",
	danger: "before:absolute before:inset-x-0 before:top-0 before:h-[3px] before:bg-err",
};

const FOCUSABLE =
	'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function useModalFocusTrap(blockEnter: boolean) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const previous = document.activeElement as HTMLElement | null;
		if (ref.current && !ref.current.contains(document.activeElement)) {
			ref.current.querySelector<HTMLElement>(FOCUSABLE)?.focus();
		}
		return () => previous?.focus?.();
	}, []);
	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (blockEnter && event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (event.key !== "Tab" || !ref.current) return;
		const nodes = Array.from(ref.current.querySelectorAll<HTMLElement>(FOCUSABLE));
		const next = trapFocusIndex(
			nodes.length,
			nodes.indexOf(document.activeElement as HTMLElement),
			event.shiftKey,
		);
		if (next < 0) return;
		event.preventDefault();
		nodes[next]?.focus();
	};
	return { ref, onKeyDown };
}

function ModalHeader({
	titleId,
	title,
	subtitle,
	onClose,
}: {
	titleId: string;
	title: ReactNode;
	subtitle?: ReactNode;
	onClose?: () => void;
}) {
	const t = useT();
	return (
		<div className="drone-modal-header flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
			<div className="min-w-0 flex-1">
				<h2 id={titleId} className="text-[14px] font-semibold text-ink">
					{title}
				</h2>
				{subtitle && <p className="mt-1 text-[12px] text-ink-dim">{subtitle}</p>}
			</div>
			{onClose && (
				<button
					type="button"
					className="shrink-0 rounded-lg px-2 py-1 text-ink-faint transition-colors hover:bg-hover hover:text-ink"
					onClick={onClose}
					aria-label={t("common.close")}
				>
					✕
				</button>
			)}
		</div>
	);
}

/**
 * 统一的居中弹窗壳体：与 ActionSurface / PromptCard 共用一致圆角、语义顶条、焦点陷阱与 Esc 栈。
 * drone-modal-* 类名是外壳换肤钩子（V2 的 popups.css 用），本身不带样式。
 * 经 portal 挂到 body：设置页等带 mask / overflow 的滚动区里打开的弹窗不会被裁掉。
 */
export function ModalDialog({
	title,
	subtitle,
	tone = "neutral",
	width = "standard",
	role = "dialog",
	testId,
	onClose,
	closeOnBackdrop = true,
	blockEnter = false,
	footer,
	children,
}: {
	title: ReactNode;
	subtitle?: ReactNode;
	tone?: ModalDialogTone;
	width?: ModalDialogWidth;
	role?: "dialog" | "alertdialog";
	testId?: string;
	onClose?: () => void;
	closeOnBackdrop?: boolean;
	blockEnter?: boolean;
	footer?: ReactNode;
	children: ReactNode;
}) {
	const titleId = useId();
	const layer = useDialogLayer(onClose);
	const { ref, onKeyDown } = useModalFocusTrap(blockEnter);
	const surfaceClass = `drone-modal relative flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden rounded-2xl border border-border bg-surface text-ink shadow-dialog ${WIDTH[width]} ${TONE_BAR[tone]}`;
	const content = (
		<>
			<ModalHeader titleId={titleId} title={title} subtitle={subtitle} onClose={onClose} />
			<div className="drone-modal-body min-h-0 flex-1 scroll-fade overflow-y-auto px-5 py-4 text-[13px] text-ink-2">
				{children}
			</div>
			{footer && (
				<div className="drone-modal-footer flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-canvas/60 px-5 py-3">
					{footer}
				</div>
			)}
		</>
	);
	return createPortal(
		// biome-ignore lint/a11y/noStaticElementInteractions: backdrop click closes when enabled; Escape/buttons remain keyboard path
		<div
			className="drone-modal-backdrop fixed inset-0 flex items-center justify-center bg-ink/20 p-4 backdrop-blur-[1px]"
			role="presentation"
			hidden={!layer.isTop}
			inert={!layer.isTop}
			style={{ zIndex: `calc(var(--z-dialog-top) + ${layer.depth})` }}
			onMouseDown={(event) => {
				if (closeOnBackdrop && event.target === event.currentTarget) onClose?.();
			}}
		>
			{role === "alertdialog" ? (
				<div
					ref={ref}
					role="alertdialog"
					aria-modal="true"
					aria-labelledby={titleId}
					data-testid={testId}
					data-tone={tone}
					onKeyDown={onKeyDown}
					className={surfaceClass}
				>
					{content}
				</div>
			) : (
				<div
					ref={ref}
					role="dialog"
					aria-modal="true"
					aria-labelledby={titleId}
					data-testid={testId}
					data-tone={tone}
					onKeyDown={onKeyDown}
					className={surfaceClass}
				>
					{content}
				</div>
			)}
		</div>,
		document.body,
	);
}
