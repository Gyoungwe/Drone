import type { MemoryCreateInput, MemoryEntryRef, MemoryEntryView } from "@drone/shared";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useI18nStore } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import {
	buildConsolidationPlan,
	type ConsolidationCandidate,
	saveConsolidationSnapshot,
} from "./memory-consolidate";

export interface MemoryConsolidateModalProps {
	entries: readonly MemoryEntryView[];
	cwd: string | null;
	onClose: () => void;
	onApplied: () => Promise<void>;
}

function toCreateType(raw?: string): MemoryCreateInput["type"] {
	if (raw === "user" || raw === "project" || raw === "reference" || raw === "feedback") return raw;
	return "project";
}

function toCreateInput(entry: MemoryEntryView): MemoryCreateInput {
	return {
		layer: entry.layer,
		kind: "file",
		claim: entry.claim === "judgment" ? "judgment" : "fact",
		type: toCreateType(entry.type),
		title: entry.title,
		description: entry.description,
		body: entry.body,
	};
}

async function runConsolidationPlan(
	cwd: string | null,
	selectedCandidates: readonly ConsolidationCandidate[],
): Promise<{ mutated: boolean }> {
	const pi = getPi();
	const createdRefs: MemoryEntryRef[] = [];
	const deletedInputs: MemoryCreateInput[] = [];
	try {
		for (const group of selectedCandidates) {
			const primaryType = toCreateType(group.sourceEntries[0]?.type);
			const created = await pi.memoryCreate(cwd, {
				layer: group.layer,
				kind: "file",
				claim: group.sourceEntries[0]?.claim === "judgment" ? "judgment" : "fact",
				type: primaryType,
				title: group.title,
				description: group.description,
				body: group.body,
			});
			createdRefs.push(created.ref);
			for (const src of group.sourceEntries) {
				await pi.memoryDelete(cwd, src.ref);
				deletedInputs.push(toCreateInput(src));
			}
		}
		return { mutated: createdRefs.length > 0 || deletedInputs.length > 0 };
	} finally {
		if (createdRefs.length > 0 || deletedInputs.length > 0) {
			saveConsolidationSnapshot({ savedAt: Date.now(), cwd, createdRefs, deletedInputs });
		}
	}
}

function ConsolidateCandidateList(props: {
	candidates: readonly ConsolidationCandidate[];
	selectedIds: ReadonlySet<string>;
	isEn: boolean;
	onToggle: (id: string) => void;
}) {
	if (props.candidates.length === 0) {
		return (
			<p className="v2-kn-faint" data-testid="v2-kn-consolidate-empty">
				{props.isEn
					? "Current memories are already tidy—no duplicate or fragmented clusters found."
					: "当前记忆已经比较整洁，暂未发现可归并的重复或零碎短句。"}
			</p>
		);
	}
	return (
		<div className="v2-kn-consolidate-list">
			{props.candidates.map((cand) => (
				<label key={cand.id} className="v2-kn-consolidate-card">
					<div className="v2-kn-consolidate-card-head">
						<input
							type="checkbox"
							checked={props.selectedIds.has(cand.id)}
							onChange={() => props.onToggle(cand.id)}
						/>
						<strong>{cand.title}</strong>
						<span className="v2-kn-badge">{cand.sourceEntries.length} → 1</span>
						<span className="v2-kn-faint">
							{cand.reason === "duplicate"
								? props.isEn
									? "Near-duplicate"
									: "近似重复"
								: props.isEn
									? "Fragmented notes"
									: "同主题碎片"}
						</span>
					</div>
					<div className="v2-kn-consolidate-diff">
						<div className="v2-kn-consolidate-before">
							{cand.sourceEntries.map((src) => (
								<span
									key={`${src.ref.layer}:${src.ref.kind}:${src.ref.kind === "file" ? src.ref.file : src.ref.id}`}
								>
									• {src.title}
								</span>
							))}
						</div>
						<pre className="v2-kn-consolidate-after">{cand.body}</pre>
					</div>
				</label>
			))}
		</div>
	);
}

function ConsolidateDialogFooter(props: {
	isEn: boolean;
	selectedCount: number;
	busy: boolean;
	onClose: () => void;
	onApply: () => void;
}) {
	return (
		<div className="v2-kn-dialog-foot">
			<span className="v2-kn-faint tabular-nums">
				{props.isEn
					? `Selected ${props.selectedCount} merge groups`
					: `已选 ${props.selectedCount} 组归并方案`}
			</span>
			<div className="v2-kn-dialog-actions">
				<button type="button" className="v2-cap-btn is-small" disabled={props.busy} onClick={props.onClose}>
					{props.isEn ? "Cancel" : "取消"}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small is-primary"
					disabled={props.busy || props.selectedCount === 0}
					onClick={props.onApply}
					data-testid="v2-kn-consolidate-apply-btn"
				>
					{props.busy
						? props.isEn
							? "Applying…"
							: "正在写回…"
						: props.isEn
							? "Apply & Save Snapshot"
							: "确认归并写回"}
				</button>
			</div>
		</div>
	);
}

function useConsolidateDialogState(entries: readonly MemoryEntryView[], isEn: boolean) {
	const plan = useMemo(() => buildConsolidationPlan(entries, isEn), [entries, isEn]);
	const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
		() => new Set(plan.candidates.map((c) => c.id)),
	);
	const selectedCandidates = useMemo(
		() => plan.candidates.filter((c) => selectedIds.has(c.id)),
		[plan.candidates, selectedIds],
	);
	const reducedCount = selectedCandidates.reduce((sum, c) => sum + (c.sourceEntries.length - 1), 0);
	const projectedAfter = Math.max(0, plan.beforeCount - reducedCount);
	const toggle = (id: string) =>
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	return { plan, selectedIds, selectedCandidates, projectedAfter, toggle };
}

/** 原生 <dialog closedby="any"> 记忆归并整理弹窗：对比预览并支持一键写回与快照回滚。 */
export function MemoryConsolidateModal({ entries, cwd, onClose, onApplied }: MemoryConsolidateModalProps) {
	const isEn = useI18nStore((s) => s.language === "en");
	const titleId = useId();
	const dialogRef = useRef<HTMLDialogElement | null>(null);
	const { plan, selectedIds, selectedCandidates, projectedAfter, toggle } = useConsolidateDialogState(
		entries,
		isEn,
	);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		const el = dialogRef.current;
		if (el && !el.open && typeof el.showModal === "function") el.showModal();
	}, []);

	const applyPlan = async () => {
		if (busy || selectedCandidates.length === 0) return;
		setBusy(true);
		try {
			await runConsolidationPlan(cwd, selectedCandidates);
			await onApplied();
			onClose();
		} catch (e) {
			await onApplied().catch(() => undefined);
			pushToast("error", "memoryPage.errors.unknown", e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<dialog
			ref={dialogRef}
			closedby={busy ? "none" : "any"}
			aria-labelledby={titleId}
			className="v2-kn-native-dialog"
			data-testid="v2-kn-memory-consolidate-modal"
			onClose={() => !busy && onClose()}
		>
			<div className="v2-kn-dialog-head">
				<div>
					<h2 id={titleId} className="v2-kn-dialog-title">
						{isEn ? "Consolidate Fragmented Memories" : "整理零碎记忆"}
					</h2>
					<p className="v2-kn-dialog-sub">
						{isEn
							? `Before: ${plan.beforeCount} items → After: ${projectedAfter} structured notes (undo snapshot saved automatically).`
							: `整理前 ${plan.beforeCount} 条 → 归并后 ${projectedAfter} 条结构化要点（自动保存快照，支持一键恢复）。`}
					</p>
				</div>
				<button
					type="button"
					className="v2-cap-btn is-small"
					disabled={busy}
					onClick={onClose}
					aria-label={isEn ? "Close" : "关闭"}
				>
					×
				</button>
			</div>
			<div className="v2-kn-dialog-body">
				<ConsolidateCandidateList
					candidates={plan.candidates}
					selectedIds={selectedIds}
					isEn={isEn}
					onToggle={toggle}
				/>
			</div>
			<ConsolidateDialogFooter
				isEn={isEn}
				selectedCount={selectedCandidates.length}
				busy={busy}
				onClose={onClose}
				onApply={() => void applyPlan()}
			/>
		</dialog>
	);
}
