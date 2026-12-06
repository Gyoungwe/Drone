import type { ReactNode } from "react";
import "./primitives.css";

export interface FoldProps {
	summary: ReactNode;
	trailing?: ReactNode;
	/** 传相同 name 可组成原生互斥手风琴（<details name>） */
	name?: string;
	open?: boolean;
	defaultOpen?: boolean;
	onToggle?: (open: boolean) => void;
	className?: string;
	testId?: string;
	children: ReactNode;
}

/** 原生 <details>/<summary> 语义折叠原语（遵守 MWG accordion：summary 不嵌 heading）。 */
export function Fold({
	summary,
	trailing,
	name,
	open,
	defaultOpen,
	onToggle,
	className,
	testId,
	children,
}: FoldProps) {
	return (
		<details
			name={name}
			open={open ?? defaultOpen}
			data-testid={testId}
			className={`v2-fold${className ? ` ${className}` : ""}`}
			onToggle={(event) => onToggle?.(event.currentTarget.open)}
		>
			<summary className="v2-fold-summary">
				<span className="v2-fold-label">{summary}</span>
				{trailing && <span className="v2-fold-trailing">{trailing}</span>}
			</summary>
			<div className="v2-fold-body">{children}</div>
		</details>
	);
}
