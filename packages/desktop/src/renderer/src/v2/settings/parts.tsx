import type { ReactNode } from "react";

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

/** 胶囊分段选择（选中项墨底反白） */
export function Segmented<V extends string | number>({
	value,
	options,
	onChange,
	label,
}: {
	value: V;
	options: readonly { value: V; label: string }[];
	onChange: (value: V) => void;
	label: string;
}) {
	return (
		<fieldset className="v2-set-seg">
			<legend className="sr-only">{label}</legend>
			{options.map((opt) => (
				<button
					key={String(opt.value)}
					type="button"
					aria-pressed={opt.value === value}
					className={opt.value === value ? "is-on" : ""}
					onClick={() => onChange(opt.value)}
				>
					{opt.label}
				</button>
			))}
		</fieldset>
	);
}

export function Select({
	value,
	options,
	onChange,
	label,
	disabled,
}: {
	value: string;
	options: readonly { value: string; label: string }[];
	onChange: (value: string) => void;
	label: string;
	disabled?: boolean;
}) {
	return (
		<select
			className="v2-set-select"
			aria-label={label}
			value={value}
			disabled={disabled}
			onChange={(e) => onChange(e.target.value)}
		>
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

/** 快捷键胶囊（等宽，只读） */
export function Keycap({ children }: { children: ReactNode }) {
	return <kbd className="v2-set-kbd">{children}</kbd>;
}
