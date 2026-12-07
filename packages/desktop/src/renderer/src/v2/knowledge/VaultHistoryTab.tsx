import type { KnowledgeReviewHistoryItemView, KnowledgeTidyHistoryItemView } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { V2Button } from "../primitives";
import { StatusChip, StreamBar } from "../settings/parts";

const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

type HistoryEntry =
	| { kind: "tidy" | "mode-b"; id: string; time: number; count: number; reverted: boolean }
	| { kind: "review"; id: string; time: number; path: string; expectedHash: string };

export interface VaultHistoryTabProps {
	revision: number | null;
	cwd?: string;
	onMutated: () => void;
}

function isModeBBatch(item: KnowledgeTidyHistoryItemView): boolean {
	if (item.kind === "mode-b") return true;
	return (
		item.kind === "text" &&
		Array.isArray(item.items) &&
		item.items.length > 0 &&
		item.items.every((entry) => entry.beforeHash === "")
	);
}

function isBatchReverted(item: KnowledgeTidyHistoryItemView): boolean {
	if (item.undoneAt || item.revertedAt) return true;
	return (
		Array.isArray(item.items) &&
		item.items.length > 0 &&
		item.items.every((entry) => entry.status === "undone")
	);
}

async function fetchVaultHistory(revision: number, cwd?: string): Promise<HistoryEntry[]> {
	const scope = cwd ? { cwd } : {};
	const [tidyRes, reviewRes] = await Promise.allSettled([
		getPi().knowledgeRead({ query: "tidyHistory", input: { revision }, ...scope }) as Promise<
			KnowledgeTidyHistoryItemView[]
		>,
		getPi().knowledgeRead({ query: "reviewHistory", input: { revision }, ...scope }) as Promise<{
			items?: KnowledgeReviewHistoryItemView[];
		}>,
	]);
	const next: HistoryEntry[] = [];
	if (tidyRes.status === "fulfilled" && Array.isArray(tidyRes.value)) {
		for (const item of tidyRes.value) {
			next.push({
				kind: isModeBBatch(item) ? "mode-b" : "tidy",
				id: item.id,
				time: item.createdAt,
				count: item.items?.length ?? 0,
				reverted: isBatchReverted(item),
			});
		}
	}
	if (reviewRes.status === "fulfilled" && Array.isArray(reviewRes.value?.items)) {
		for (const item of reviewRes.value.items) {
			next.push({
				kind: "review",
				id: item.id,
				time: item.reviewedAt,
				path: item.path,
				expectedHash: item.afterHash,
			});
		}
	}
	return next.sort((a, b) => b.time - a.time);
}

function HistoryEntryRow({
	entry,
	busy,
	onUndo,
}: {
	entry: HistoryEntry;
	busy: boolean;
	onUndo: (entry: HistoryEntry) => void;
}) {
	const t = useT();
	const chipKey =
		entry.kind === "mode-b"
			? "memoryPage.v2.tidy.historyModeB"
			: entry.kind === "tidy"
				? "memoryPage.v2.tidy.historyTidy"
				: "memoryPage.v2.tidy.historyReview";
	const isReverted = entry.kind !== "review" && entry.reverted;
	return (
		<li className="v2-kn-history-row">
			<div>
				<div className="v2-kn-history-title">
					<StatusChip tone={entry.kind === "review" ? "idle" : "ok"}>{t(chipKey)}</StatusChip>
					<span className="v2-kn-mono">
						{entry.kind === "review"
							? entry.path
							: t("memoryPage.v2.tidy.historyCount", { count: entry.count })}
					</span>
				</div>
				<div className="v2-kn-history-meta">{new Date(entry.time).toLocaleString()}</div>
			</div>
			<V2Button
				size="sm"
				disabled={busy || isReverted}
				onClick={() => onUndo(entry)}
				data-testid={`v2-kn-undo-${entry.id}`}
			>
				{isReverted ? t("memoryPage.v2.tidy.revertedLabel") : t("memoryPage.v2.tidy.undoBtn")}
			</V2Button>
		</li>
	);
}

/** 变更历史与一键撤销页签：聚合整理批次与 Wiki 写入记录，支持整批撤销。 */
export function VaultHistoryTab({ revision, cwd, onMutated }: VaultHistoryTabProps) {
	const t = useT();
	const [entries, setEntries] = useState<HistoryEntry[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const loadHistory = useCallback(async () => {
		if (revision === null) return;
		setBusy(true);
		setError(null);
		try {
			setEntries(await fetchVaultHistory(revision, cwd));
		} catch (e) {
			setError(errMsg(e));
		} finally {
			setBusy(false);
		}
	}, [revision, cwd]);

	useEffect(() => {
		void loadHistory();
	}, [loadHistory]);

	const undo = async (entry: HistoryEntry) => {
		if (revision === null) return;
		setBusy(true);
		setError(null);
		try {
			const scope = cwd ? { cwd } : {};
			await getPi().knowledgeAct(
				entry.kind === "review"
					? {
							action: "reviewUndo",
							input: { revision, id: entry.id, expectedHash: entry.expectedHash },
							...scope,
						}
					: entry.kind === "mode-b"
						? { action: "modeBUndo", input: { revision, batchId: entry.id }, ...scope }
						: { action: "tidyUndo", input: { revision, batchId: entry.id }, ...scope },
			);
			pushToast("info", "memoryPage.v2.tidy.undoToast", entry.id.slice(0, 8));
			await loadHistory();
			onMutated();
		} catch (e) {
			setError(errMsg(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="v2-kn-tidy-tab" data-testid="v2-kn-history-tab">
			<StreamBar active={busy} />
			{error && (
				<p role="alert" className="v2-cap-note">
					{error}
				</p>
			)}
			{entries.length === 0 ? (
				<div className="v2-kn-empty">{t("memoryPage.v2.tidy.emptyHistory")}</div>
			) : (
				<ul className="v2-kn-history-list">
					{entries.map((entry) => (
						<HistoryEntryRow
							key={`${entry.kind}-${entry.id}`}
							entry={entry}
							busy={busy}
							onUndo={(e) => void undo(e)}
						/>
					))}
				</ul>
			)}
		</div>
	);
}
