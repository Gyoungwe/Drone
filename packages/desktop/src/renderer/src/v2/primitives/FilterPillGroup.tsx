import type { ReactNode } from "react";
import "./primitives-nav.css";

export interface FilterPillItem<T extends string = string> {
	id: T;
	label: ReactNode;
	count?: number;
	suffix?: ReactNode;
	active: boolean;
	disabled?: boolean;
	title?: string;
}

export interface FilterPillGroupProps<T extends string = string> {
	mode?: "single" | "multi";
	items: readonly FilterPillItem<T>[];
	onToggle: (id: T) => void;
	ariaLabel: string;
	className?: string;
	testId?: string;
}

/** 筛选/多选胶囊组（999px 全圆角专享，单选用 radiogroup，多选用 aria-pressed）。 */
export function FilterPillGroup<T extends string = string>({
	mode = "single",
	items,
	onToggle,
	ariaLabel,
	className,
	testId,
}: FilterPillGroupProps<T>) {
	const classes = `v2-fpills${className ? ` ${className}` : ""}`;
	if (mode === "single") {
		return (
			<div role="radiogroup" aria-label={ariaLabel} data-testid={testId} className={classes}>
				{items.map((item) => (
					// biome-ignore lint/a11y/useSemanticElements: pill radio control inside ARIA radiogroup
					<button
						key={item.id}
						type="button"
						role="radio"
						aria-checked={item.active}
						disabled={item.disabled}
						title={item.title}
						className={`v2-fpill${item.active ? " is-active" : ""}`}
						onClick={() => onToggle(item.id)}
					>
						<span>{item.label}</span>
						{item.count !== undefined && <span className="v2-fpill-count">{item.count}</span>}
						{item.suffix}
					</button>
				))}
			</div>
		);
	}
	return (
		<fieldset data-testid={testId} className={classes}>
			<legend className="sr-only">{ariaLabel}</legend>
			{items.map((item) => (
				<button
					key={item.id}
					type="button"
					aria-pressed={item.active}
					disabled={item.disabled}
					title={item.title}
					className={`v2-fpill${item.active ? " is-active" : ""}`}
					onClick={() => onToggle(item.id)}
				>
					<span>{item.label}</span>
					{item.count !== undefined && <span className="v2-fpill-count">{item.count}</span>}
					{item.suffix}
				</button>
			))}
		</fieldset>
	);
}
