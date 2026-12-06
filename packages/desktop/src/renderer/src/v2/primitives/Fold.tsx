import { type ReactNode, useState } from "react";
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
	const controlled = open !== undefined;
	const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean | undefined>(defaultOpen);
	const resolvedOpen = controlled ? open : uncontrolledOpen;
	return (
		<details
			name={name}
			open={resolvedOpen}
			data-testid={testId}
			className={`v2-fold${className ? ` ${className}` : ""}`}
			onToggle={(event) => {
				const next = event.currentTarget.open;
				if (!controlled) setUncontrolledOpen(next);
				if (next !== Boolean(resolvedOpen)) onToggle?.(next);
			}}
		>
			<summary className="v2-fold-summary">
				<span className="v2-fold-label">{summary}</span>
				{trailing && <span className="v2-fold-trailing">{trailing}</span>}
			</summary>
			<div className="v2-fold-body">{children}</div>
		</details>
	);
}
