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

/** 知识库文档、Wiki 词条与记忆条目的统一删除按钮（回收站图标 + 可访问标签）。 */
export function TrashButton({
	label,
	title,
	disabled,
	compact,
	onClick,
}: {
	label: string;
	title?: string;
	disabled?: boolean;
	compact?: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			className={compact ? "v2-kn-del-btn is-compact" : "v2-kn-del-btn"}
			aria-label={label}
			title={title ?? label}
			disabled={disabled}
			onClick={(e) => {
				e.stopPropagation();
				onClick();
			}}
		>
			<svg
				width="13"
				height="13"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.8"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
			>
				<path d="M3 6h18" />
				<path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
				<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
				<line x1="10" y1="11" x2="10" y2="17" />
				<line x1="14" y1="11" x2="14" y2="17" />
			</svg>
			<span>{label}</span>
		</button>
	);
}
