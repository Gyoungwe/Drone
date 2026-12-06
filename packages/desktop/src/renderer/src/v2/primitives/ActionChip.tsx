import type { ButtonHTMLAttributes, ReactNode } from "react";
import "./primitives-nav.css";

export interface ActionChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	icon?: ReactNode;
	label: ReactNode;
	trailing?: ReactNode;
	caret?: boolean;
	active?: boolean;
}

/** 工具栏轻描边全圆角芯片（26–28px，999px 圆角，用于输入框芯片、模型切换、Vault 入口等）。 */
export function ActionChip({
	icon,
	label,
	trailing,
	caret = false,
	active = false,
	type = "button",
	className,
	...rest
}: ActionChipProps) {
	return (
		<button
			type={type}
			className={`v2-achip${active ? " is-active" : ""}${className ? ` ${className}` : ""}`}
			{...rest}
		>
			{icon && (
				<span className="v2-achip-icon" aria-hidden="true">
					{icon}
				</span>
			)}
			<span className="v2-achip-label">{label}</span>
			{trailing && <span className="v2-achip-trailing">{trailing}</span>}
			{caret && (
				<svg
					className="v2-achip-caret"
					width="10"
					height="10"
					viewBox="0 0 12 12"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.6"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M3 4.5 6 7.5 9 4.5" />
				</svg>
			)}
		</button>
	);
}
