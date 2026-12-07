import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import "./primitives-nav.css";

export interface UnderlineTabItem<T extends string = string> {
	id: T;
	label: ReactNode;
	count?: number;
	disabled?: boolean;
}

export interface UnderlineTabsProps<T extends string = string> {
	tabs: readonly UnderlineTabItem<T>[];
	value: T;
	onChange: (id: T) => void;
	ariaLabel: string;
	className?: string;
	testId?: string;
}

/** 页面级子视图下划线页签（1px 底线，支持键盘左右/Home/End 切换）。 */
export function UnderlineTabs<T extends string = string>({
	tabs,
	value,
	onChange,
	ariaLabel,
	className,
	testId,
}: UnderlineTabsProps<T>) {
	const listRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!value) return;
		const active = listRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
		if (active && typeof active.scrollIntoView === "function") {
			active.scrollIntoView({ block: "nearest", inline: "nearest" });
		}
	}, [value]);

	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
		const enabled = tabs.map((tab, i) => ({ tab, i })).filter((entry) => !entry.tab.disabled);
		if (enabled.length === 0) return;
		const pos = enabled.findIndex((entry) => entry.i === index);
		let target: { tab: UnderlineTabItem<T>; i: number } | undefined;
		if (event.key === "ArrowRight") {
			target = enabled[(pos + 1) % enabled.length];
		} else if (event.key === "ArrowLeft") {
			target = enabled[(pos - 1 + enabled.length) % enabled.length];
		} else if (event.key === "Home") {
			target = enabled[0];
		} else if (event.key === "End") {
			target = enabled.at(-1);
		}
		if (!target) return;
		event.preventDefault();
		onChange(target.tab.id);
		const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
		buttons?.[target.i]?.focus();
	};

	return (
		<div
			ref={listRef}
			role="tablist"
			aria-label={ariaLabel}
			data-testid={testId}
			className={`v2-utabs${className ? ` ${className}` : ""}`}
		>
			{tabs.map((tab, index) => {
				const selected = tab.id === value;
				return (
					<button
						key={tab.id}
						type="button"
						role="tab"
						aria-selected={selected}
						tabIndex={selected ? 0 : -1}
						disabled={tab.disabled}
						className={`v2-utab${selected ? " is-active" : ""}`}
						onClick={() => onChange(tab.id)}
						onKeyDown={(e) => onKeyDown(e, index)}
					>
						<span>{tab.label}</span>
						{tab.count !== undefined && <span className="v2-utab-count">{tab.count}</span>}
					</button>
				);
			})}
		</div>
	);
}
