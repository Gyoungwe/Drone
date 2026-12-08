import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";

export type PromptCardTone = "neutral" | "accent" | "warn" | "danger";

const CARD_TONE: Record<PromptCardTone, string> = {
	neutral: "border-border bg-surface",
	accent: "border-border border-l-2 border-l-ink bg-surface",
	warn: "border-border border-l-2 border-l-warn bg-surface",
	danger: "border-err/40 border-l-2 border-l-err bg-err/5",
};

const TITLE_TONE: Record<PromptCardTone, string> = {
	neutral: "text-ink",
	accent: "text-ink",
	warn: "text-ink",
	danger: "text-ink",
};

/** 统一的快捷键胶囊（审批坞、问询卡与弹窗按钮共用）。 */
export function PromptKbd({ children, inverted = false }: { children: ReactNode; inverted?: boolean }) {
	return (
		<span
			aria-hidden="true"
			className={`ml-2 inline-block rounded px-1 py-0.5 font-mono text-[11px] leading-none ${
				inverted ? "bg-on-ink/15 text-on-ink/80" : "bg-hover text-ink-faint"
			}`}
		>
			{children}
		</span>
	);
}

/** 统一的内联等宽详情框（命令预览、路径、摘要说明共用）。 */
export function PromptDetailBox({ children, className = "" }: { children: ReactNode; className?: string }) {
	return (
		<p
			className={`max-h-28 scroll-fade overflow-y-auto rounded-lg border border-border/80 bg-canvas/70 px-3 py-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-ink-2 select-text ${className}`}
		>
			{children}
		</p>
	);
}

/**
 * 统一的内联 / 底部交互卡片骨架：权限审批坞、ask_user 问询卡、Bot 确认卡与不可逆危险确认卡共用。
 * 规范：左语义边条 + 统一标题行 + 清晰正文/详情区 + 统一底栏动作顺序（辅助/取消在左，主操作/危险操作在右）。
 */
export function PromptCard({
	tone = "neutral",
	icon,
	title,
	titleMono = false,
	headerRight,
	children,
	error,
	footer,
	role,
	ariaModal,
	ariaLabel,
	ariaBusy,
	testId,
	cardRef,
	className = "",
	bodyClassName = "",
	onKeyDown,
}: {
	tone?: PromptCardTone;
	icon?: ReactNode;
	title: ReactNode;
	titleMono?: boolean;
	headerRight?: ReactNode;
	children?: ReactNode;
	error?: ReactNode;
	footer?: ReactNode;
	role?: "dialog" | "alertdialog" | "region";
	ariaModal?: boolean;
	ariaLabel?: string;
	ariaBusy?: boolean;
	testId?: string;
	cardRef?: RefObject<HTMLDivElement | null>;
	className?: string;
	bodyClassName?: string;
	onKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void;
}) {
	const surfaceClass = `overflow-hidden rounded-xl border shadow-soft ${CARD_TONE[tone]} ${className}`;
	const content = (
		<>
			<div className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-2">
				{icon && (
					<span className="shrink-0" aria-hidden="true">
						{icon}
					</span>
				)}
				<h3
					className={`min-w-0 flex-1 truncate text-[13px] font-semibold ${titleMono ? "font-mono" : ""} ${TITLE_TONE[tone]}`}
				>
					{title}
				</h3>
				{headerRight}
			</div>
			{children && (
				<div className={`px-4 pb-3 text-[12px] leading-relaxed text-ink-2 ${bodyClassName}`}>{children}</div>
			)}
			{error && (
				<div className="shrink-0 px-4 pb-3">
					<p className="rounded-lg bg-err/10 px-3 py-2 text-[12px] break-all text-err" role="alert">
						{error}
					</p>
				</div>
			)}
			{footer && (
				<div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/70 bg-canvas/50 px-4 py-2">
					{footer}
				</div>
			)}
		</>
	);

	if (role === "alertdialog") {
		return (
			<div
				ref={cardRef}
				role="alertdialog"
				aria-modal={ariaModal}
				aria-label={ariaLabel}
				aria-busy={ariaBusy}
				data-testid={testId}
				data-prompt-tone={tone}
				onKeyDown={onKeyDown}
				className={surfaceClass}
			>
				{content}
			</div>
		);
	}
	if (role === "dialog") {
		return (
			<div
				ref={cardRef}
				role="dialog"
				aria-modal={ariaModal}
				aria-label={ariaLabel}
				aria-busy={ariaBusy}
				data-testid={testId}
				data-prompt-tone={tone}
				onKeyDown={onKeyDown}
				className={surfaceClass}
			>
				{content}
			</div>
		);
	}
	return (
		<section
			ref={cardRef as RefObject<HTMLElement | null> | undefined}
			aria-label={ariaLabel}
			aria-busy={ariaBusy}
			data-testid={testId}
			data-prompt-tone={tone}
			onKeyDown={onKeyDown}
			className={surfaceClass}
		>
			{content}
		</section>
	);
}
