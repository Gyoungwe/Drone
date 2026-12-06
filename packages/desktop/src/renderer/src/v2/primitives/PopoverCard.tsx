import { type CSSProperties, type ReactNode, useEffect, useRef } from "react";
import "./primitives-nav.css";

export type PopoverPlacement = "bottom-start" | "bottom-end" | "top-start" | "top-end";

export interface PopoverCardProps {
	id?: string;
	mode?: "auto" | "manual";
	/** 关联触发器的 CSS anchor-name（如 `--my-anchor`），配合 position-anchor 与自动翻转 */
	anchorName?: string;
	placement?: PopoverPlacement;
	/** 受控开关态；不传时由声明式 popoverTarget 控制 */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	ariaLabel?: string;
	className?: string;
	testId?: string;
	children: ReactNode;
}

/**
 * 原生 Popover API + CSS Anchor Positioning 浮层卡片原语（10px 圆角 var(--radius-lg)）。
 * 自动翻转策略：position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline。
 */
export function PopoverCard({
	id,
	mode = "auto",
	anchorName,
	placement = "bottom-start",
	open,
	onOpenChange,
	ariaLabel,
	className,
	testId,
	children,
}: PopoverCardProps) {
	const ref = useRef<HTMLElement>(null);

	useEffect(() => {
		const el = ref.current;
		if (!el || open === undefined) return;
		if (open) {
			if (typeof el.showPopover === "function") {
				if (!el.matches(":popover-open")) el.showPopover();
			} else {
				el.setAttribute("data-popover-open", "true");
			}
		} else if (typeof el.hidePopover === "function") {
			if (el.matches(":popover-open")) el.hidePopover();
		} else {
			el.removeAttribute("data-popover-open");
		}
	}, [open]);

	useEffect(() => {
		const el = ref.current;
		if (!el || !onOpenChange) return;
		const onToggle = (event: Event) => {
			const next = (event as ToggleEvent).newState === "open";
			onOpenChange(next);
		};
		el.addEventListener("toggle", onToggle);
		return () => el.removeEventListener("toggle", onToggle);
	}, [onOpenChange]);

	const style: CSSProperties | undefined = anchorName
		? ({ positionAnchor: anchorName } as CSSProperties)
		: undefined;

	return (
		<section
			ref={ref}
			id={id}
			popover={mode}
			aria-label={ariaLabel}
			data-testid={testId}
			data-placement={placement}
			style={style}
			className={`v2-popover-card${className ? ` ${className}` : ""}`}
		>
			{children}
		</section>
	);
}
