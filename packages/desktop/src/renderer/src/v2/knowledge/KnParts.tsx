import type { ReactNode } from "react";
import type { KbFileExt, LinkedMemory, WikiNode } from "./types";

/** 三层共用的小积木：词条芯片、文件类型徽标、小节标题行、记忆引文块、页内说明行。 */

export function WikiChip({ node, onClick, label }: { node: WikiNode; onClick: () => void; label?: string }) {
	return (
		<button
			type="button"
			className="v2-kn-chip"
			onClick={(e) => {
				e.stopPropagation();
				onClick();
			}}
		>
			{label ?? `[[${node.slug}]]`}
		</button>
	);
}

export function FileBadge({ ext, large }: { ext: KbFileExt; large?: boolean }) {
	return (
		<span className={large ? "v2-kn-badge is-large" : "v2-kn-badge"} data-ext={ext}>
			{ext}
		</span>
	);
}

/** 右栏 / 列表里的小节标题：左标题，右等宽计数。 */
export function GroupHead({ label, count }: { label: string; count?: ReactNode }) {
	return (
		<div className="v2-kn-group-head">
			<span>{label}</span>
			{count !== undefined && <span className="v2-kn-mono">{count}</span>}
		</div>
	);
}

/** 列表上方一行说明 + 右侧计数（知识库 / 记忆层）。 */
export function ListHint({ text, count }: { text: string; count: string }) {
	return (
		<div className="v2-kn-list-hint">
			<span>{text}</span>
			<span className="v2-kn-mono">{count}</span>
		</div>
	);
}

export function MemoryQuote({ memory }: { memory: LinkedMemory }) {
	return <div className="v2-kn-quote">{memory.content}</div>;
}

/** 阅读器里的分页细线标题（等宽小字 + 延伸细线）。 */
export function PageRule({ label }: { label: string }) {
	return (
		<div className="v2-kn-rule">
			<span>{label}</span>
			<span className="v2-kn-rule-line" />
		</div>
	);
}

export function pickAll<T extends { id: string }>(list: readonly T[], ids: readonly string[]): T[] {
	return ids.flatMap((id) => list.find((item) => item.id === id) ?? []);
}
