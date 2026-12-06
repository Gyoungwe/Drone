import type { ButtonHTMLAttributes } from "react";
import "./primitives.css";

export type V2ButtonVariant = "primary" | "secondary" | "ghost" | "destructive" | "link";
export type V2ButtonSize = "xs" | "sm" | "md" | "touch";

export interface V2ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	variant?: V2ButtonVariant;
	size?: V2ButtonSize;
	iconOnly?: boolean;
}

/**
 * 全站统一动作按钮原语（8px 圆角 var(--radius-md)，严禁 999px 全圆角）。
 * 档位：xs(24px) / sm(28px) / md(32px) / touch(min-block-size: 44px)。
 */
export function V2Button({
	variant = "secondary",
	size = "md",
	iconOnly = false,
	type = "button",
	className,
	...rest
}: V2ButtonProps) {
	const classes = [
		"v2-btn",
		`v2-btn--${variant}`,
		`v2-btn--${size}`,
		iconOnly ? "is-icon-only" : "",
		className ?? "",
	]
		.filter(Boolean)
		.join(" ");
	return <button type={type} className={classes} {...rest} />;
}
