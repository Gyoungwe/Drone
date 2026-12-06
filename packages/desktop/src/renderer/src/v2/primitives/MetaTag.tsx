import type { ReactNode } from "react";
import "./primitives.css";

export type MetaTagTone = "default" | "accent" | "warn";

export interface MetaTagProps {
	children: ReactNode;
	tone?: MetaTagTone;
	href?: string;
	onClick?: () => void;
	title?: string;
	className?: string;
	testId?: string;
}

/** 6px 圆角等宽元标签 / 双链芯片（只读标签默认 span，给 href / onClick 时可交互）。 */
export function MetaTag({
	children,
	tone = "default",
	href,
	onClick,
	title,
	className,
	testId,
}: MetaTagProps) {
	const classes = `v2-mtag v2-mtag--${tone}${href || onClick ? " is-interactive" : ""}${className ? ` ${className}` : ""}`;
	if (href) {
		return (
			<a href={href} className={classes} title={title} data-testid={testId}>
				{children}
			</a>
		);
	}
	if (onClick) {
		return (
			<button type="button" className={classes} title={title} data-testid={testId} onClick={onClick}>
				{children}
			</button>
		);
	}
	return (
		<span className={classes} title={title} data-testid={testId}>
			{children}
		</span>
	);
}

export type CountBadgeTone = "default" | "warn";

export interface CountBadgeProps {
	count: number | string;
	tone?: CountBadgeTone;
	ariaLabel?: string;
	className?: string;
	testId?: string;
}

/** 999px 等宽数字计数角标（tabular-nums）。 */
export function CountBadge({ count, tone = "default", ariaLabel, className, testId }: CountBadgeProps) {
	return (
		<span
			className={`v2-cbadge v2-cbadge--${tone}${className ? ` ${className}` : ""}`}
			title={ariaLabel}
			data-testid={testId}
		>
			{ariaLabel ? (
				<>
					<span aria-hidden="true">{count}</span>
					<span className="sr-only">{ariaLabel}</span>
				</>
			) : (
				count
			)}
		</span>
	);
}
