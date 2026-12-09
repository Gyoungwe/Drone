import type { MemorySource, MemorySourceKind } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { localizeRuntimeMessage } from "../../i18n/localize-runtime-message";
import { pushToast } from "../../stores/toasts";
import { MemoryConsolidateModal } from "./MemoryConsolidateModal";
import { MemoryEditor, type MemoryEditorMode } from "./MemoryEditor";
import { MemoryLayerBar, MemorySourceFilterBar, type MemoryViewMode } from "./MemoryLayerBar";
import { MemoryBody, MemoryNotice, MemorySection } from "./MemoryLayerSections";
import { usePendingProposalCount } from "./MemoryProposalBanner";
import { MemorySortBar } from "./MemorySortBar";
import { loadConsolidationSnapshot, saveConsolidationSnapshot } from "./memory-consolidate";
import { useMemorySort } from "./memory-sort";
import type { KnView } from "./use-kn-view";
import { entryKey, useMemorySourceSearch } from "./use-memory-layer";

/** 记忆层（真实数据）：本项目与全局两层，支持主题分组/时间流切换、零碎记忆归并整理与快照恢复。 */

async function restoreConsolidationSnapshot(
	expectedCwd: string | null,
	reload: () => Promise<void>,
): Promise<boolean> {
	const snap = loadConsolidationSnapshot(expectedCwd);
	if (!snap) return false;
	const pi = getPi();
	for (const ref of snap.createdRefs) {
		await pi.memoryDelete(snap.cwd, ref).catch(() => undefined);
	}
	for (const input of snap.deletedInputs) {
		await pi.memoryCreate(snap.cwd, input);
	}
	saveConsolidationSnapshot(null);
	await reload();
	return true;
}

function useMemoryLayerState(memory: KnView["memory"]) {
	const [editor, setEditor] = useState<MemoryEditorMode | null>(null);
	const sortMode = useMemorySort((s) => s.mode);
	const setSortMode = useMemorySort((s) => s.setMode);
	const viewMode: MemoryViewMode = sortMode === "groups" ? "grouped" : "timeline";
	const setViewMode = (mode: MemoryViewMode) => setSortMode(mode === "grouped" ? "groups" : "recent");
	const [consolidateOpen, setConsolidateOpen] = useState(false);
	const [restoring, setRestoring] = useState(false);
	const [hasSnapshot, setHasSnapshot] = useState(() => loadConsolidationSnapshot(memory.cwd) !== null);
	const [sourceKind, setSourceKind] = useState<MemorySourceKind | "">("");
	const [sourceRef, setSourceRef] = useState("");
	const sourceSearch = useMemorySourceSearch(memory.cwd);
	const clearSourceSearch = sourceSearch.clear;
	useEffect(() => {
		setHasSnapshot(loadConsolidationSnapshot(memory.cwd) !== null);
		setSourceKind("");
		setSourceRef("");
		clearSourceSearch();
	}, [memory.cwd, clearSourceSearch]);
	const close = () => setEditor(null);
	const after = (done: Promise<boolean>) => void done.then((ok) => ok && close());
	const runSourceSearch = (kind: MemorySourceKind | "", ref: string) =>
		void sourceSearch.search(kind ? { kind, ref } : { ref });
	const pickSource = (source: MemorySource) => {
		setSourceKind(source.kind);
		setSourceRef(source.ref);
		runSourceSearch(source.kind, source.ref);
	};
	const clearSource = () => {
		setSourceKind("");
		setSourceRef("");
		sourceSearch.clear();
	};
	const restoreSnapshot = async () => {
		if (restoring) return;
		setRestoring(true);
		try {
			if (await restoreConsolidationSnapshot(memory.cwd, () => memory.page.reload())) setHasSnapshot(false);
		} catch (e) {
			pushToast("error", "memoryPage.errors.unknown", e instanceof Error ? e.message : String(e));
		} finally {
			setRestoring(false);
		}
	};
	return {
		editor,
		setEditor,
		viewMode,
		setViewMode,
		consolidateOpen,
		setConsolidateOpen,
		restoring,
		hasSnapshot,
		setHasSnapshot,
		sourceKind,
		setSourceKind,
		sourceRef,
		setSourceRef,
		sourceSearch,
		close,
		after,
		runSourceSearch,
		pickSource,
		clearSource,
		restoreSnapshot,
	};
}

function MemoryLayerModals({
	memory,
	st,
	allEntries,
}: {
	memory: KnView["memory"];
	st: ReturnType<typeof useMemoryLayerState>;
	allEntries: KnView["memory"]["global"];
}) {
	return (
		<>
			{st.editor && (
				<MemoryEditor
					mode={st.editor}
					busy={memory.page.busy}
					onClose={st.close}
					onCreate={(input) => st.after(memory.page.create(input))}
					onEdit={(entry, patch) => st.after(memory.page.edit(entry, patch))}
				/>
			)}
			{st.consolidateOpen && (
				<MemoryConsolidateModal
					entries={allEntries}
					cwd={memory.cwd}
					onClose={() => st.setConsolidateOpen(false)}
					onApplied={async () => {
						st.setHasSnapshot(loadConsolidationSnapshot() !== null);
						await memory.page.reload();
					}}
				/>
			)}
		</>
	);
}

function MemoryLayerContent({
	view,
	st,
	selectedKey,
}: {
	view: KnView;
	st: ReturnType<typeof useMemoryLayerState>;
	selectedKey: string | null;
}) {
	const t = useT();
	const memory = view.memory;
	if (st.sourceSearch.activeQuery && st.sourceSearch.results !== null) {
		return (
			<MemorySection
				title={t("memoryPage.v2.memory.sourceResultsTitle", {
					ref: st.sourceSearch.activeQuery.ref,
					count: st.sourceSearch.results.length,
				})}
				items={st.sourceSearch.results}
				total={st.sourceSearch.results.length}
				memory={memory}
				selectedKey={selectedKey}
				onSelect={view.selectMemory}
				onEdit={(entry) => st.setEditor({ kind: "edit", entry })}
				onPickSource={st.pickSource}
				action={
					<button type="button" className="v2-kn-link" onClick={st.clearSource}>
						{t("memoryPage.v2.memory.sourceClear")}
					</button>
				}
			/>
		);
	}
	return (
		<MemoryBody
			view={view}
			onEdit={(entry) => st.setEditor({ kind: "edit", entry })}
			onPickSource={st.pickSource}
		/>
	);
}

export function MemoryLayer({ view }: { view: KnView }) {
	const language = useI18nStore((s) => s.language);
	const memory = view.memory;
	const st = useMemoryLayerState(memory);
	const pendingProposalsCount = usePendingProposalCount(memory.cwd);
	const allEntries = [...(memory.project ?? []), ...memory.global];
	const selectedKey = view.inspectedMemory ? entryKey(view.inspectedMemory) : null;
	const { pendingSourcePick, clearPendingSourcePick } = view;
	useEffect(() => {
		if (!pendingSourcePick) return;
		st.pickSource(pendingSourcePick);
		clearPendingSourcePick();
	}, [pendingSourcePick, clearPendingSourcePick, st.pickSource]);
	return (
		<>
			<MemoryLayerBar
				total={memory.total}
				busy={memory.page.busy}
				ready={Boolean(memory.page.entries)}
				viewMode={st.viewMode}
				hasSnapshot={st.hasSnapshot}
				restoring={st.restoring}
				pendingProposalsCount={pendingProposalsCount}
				sideOpen={view.sideOpen}
				onOpenProposals={view.openSide}
				onViewMode={st.setViewMode}
				onConsolidate={() => st.setConsolidateOpen(true)}
				onRestoreSnapshot={() => void st.restoreSnapshot()}
				onAdd={() => st.setEditor({ kind: "create", projectAvailable: memory.project !== null })}
			/>
			<MemorySortBar />
			<MemorySourceFilterBar
				sourceKind={st.sourceKind}
				sourceRef={st.sourceRef}
				loading={st.sourceSearch.loading}
				hasActive={Boolean(st.sourceSearch.activeQuery)}
				onKindChange={st.setSourceKind}
				onRefChange={st.setSourceRef}
				onSubmit={() => st.runSourceSearch(st.sourceKind, st.sourceRef)}
				onClear={st.clearSource}
			/>
			<MemoryNotice memory={memory} />
			{st.sourceSearch.error && (
				<p className="v2-kn-memory-error" role="alert">
					{localizeRuntimeMessage(st.sourceSearch.error, language)}
				</p>
			)}
			<MemoryLayerContent view={view} st={st} selectedKey={selectedKey} />
			<MemoryLayerModals memory={memory} st={st} allEntries={allEntries} />
		</>
	);
}
