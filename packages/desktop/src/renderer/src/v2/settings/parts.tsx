import type { ReactNode } from "react";
import "../primitives/primitives.css";

/**
 * V2 设置页的排版原语（视觉规范：去框化、1px 细线分隔、标题 18/600、行标题 13/500、说明 12 淡墨）。
 * 各分页只拼这些部件，不各写一套行样式。
 */

export function PanelHeader({
	title,
	description,
	action,
}: {
	title: string;
	description: string;
	action?: ReactNode;
}) {
	return (
		<header className="v2-set-header">
			<div className="min-w-0">
				<h1 className="v2-set-title">{title}</h1>
				<p className="v2-set-desc">{description}</p>
			</div>
			{action}
		</header>
	);
}

export function GroupLabel({ children }: { children: ReactNode }) {
	return <div className="v2-set-group">{children}</div>;
}

/** 一行设置：左侧标题 + 说明（可带补充内容），右侧控件；行与行之间 1px 细线 */
export function SettingRow({
	title,
	hint,
	control,
	children,
	testId,
}: {
	title: ReactNode;
	hint?: ReactNode;
	control?: ReactNode;
	children?: ReactNode;
	testId?: string;
}) {
	return (
		<div className="v2-set-row" data-testid={testId}>
			<div className="v2-set-row-main">
				<div className="v2-set-row-title">{title}</div>
				{hint && <div className="v2-set-row-hint">{hint}</div>}
				{children}
			</div>
			{control && <div className="v2-set-row-control">{control}</div>}
		</div>
	);
}

export function Rows({ children }: { children: ReactNode }) {
	return <div className="v2-set-rows">{children}</div>;
}

export interface SegmentedOption<V extends string | number = string> {
	value: V;
	label: string;
	count?: number;
}

/** 胶囊分段选择（选中项墨底反白） */
export function Segmented<V extends string | number>({
	value,
	options,
	onChange,
	label,
	size = "md",
	fullWidth = false,
	disabled = false,
	className,
}: {
	value: V;
	options: readonly SegmentedOption<V>[];
	onChange: (value: V) => void;
	label: string;
	size?: "sm" | "md";
	fullWidth?: boolean;
	disabled?: boolean;
	className?: string;
}) {
	const classes = ["v2-set-seg", size === "sm" ? "is-sm" : "", fullWidth ? "is-full" : "", className ?? ""]
		.filter(Boolean)
		.join(" ");
	return (
		<fieldset className={classes} disabled={disabled}>
			<legend className="sr-only">{label}</legend>
			{options.map((opt) => (
				<button
					key={String(opt.value)}
					type="button"
					disabled={disabled}
					aria-pressed={opt.value === value}
					className={opt.value === value ? "is-on" : ""}
					onClick={() => onChange(opt.value)}
				>
					<span>{opt.label}</span>
					{opt.count !== undefined && <span className="v2-set-seg-count">{opt.count}</span>}
				</button>
			))}
		</fieldset>
	);
}

export interface SelectOption {
	value: string;
	label: string;
}

export function Select({
	value,
	options,
	onChange,
	label,
	disabled,
	size = "md",
	placeholder,
	className,
}: {
	value: string;
	options: readonly SelectOption[];
	onChange: (value: string) => void;
	label: string;
	disabled?: boolean;
	size?: "sm" | "md";
	placeholder?: string;
	className?: string;
}) {
	const classes = ["v2-set-select", size === "sm" ? "is-sm" : "", className ?? ""].filter(Boolean).join(" ");
	return (
		<select
			className={classes}
			aria-label={label}
			value={value}
			disabled={disabled}
			onChange={(e) => onChange(e.target.value)}
		>
			{placeholder !== undefined && (
				<option value="" disabled>
					{placeholder}
				</option>
			)}
			{options.map((opt) => (
				<option key={opt.value} value={opt.value}>
					{opt.label}
				</option>
			))}
		</select>
	);
}

export type ChipTone = "ok" | "idle" | "err" | "working" | "warn";

/** 状态标签：圆点 + 文字（已连通 / 未启用 / 失败 / 检测中 / 受限） */
export function StatusChip({ tone, children }: { tone: ChipTone; children: ReactNode }) {
	return (
		<span className={`v2-set-chip is-${tone}`}>
			<span className="v2-set-chip-dot" aria-hidden="true" />
			{children}
		</span>
	);
}

/** 2px 流光细线（--color-stream-mid → head）：只在「正在推进」时出现，如连通检测、检查更新 */
export function StreamBar({ active }: { active: boolean }) {
	if (!active) return null;
	return (
		<div className="v2-set-stream" role="progressbar" aria-busy="true">
			<span />
		</div>
	);
}
