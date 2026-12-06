import type { MemoryEntryView, MemorySource, MemorySourceKind } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { InlineBanner, V2Button } from "../primitives";
import { MemoryConsolidateModal } from "./MemoryConsolidateModal";
import { MemoryEditor, type MemoryEditorMode } from "./MemoryEditor";
import { MemoryLayerBar, MemorySourceFilterBar, type MemoryViewMode } from "./MemoryLayerBar";
import { MemoryRow } from "./MemoryRow";
import { MemorySortBar, SortedMemoryList } from "./MemorySortBar";
import { loadConsolidationSnapshot, saveConsolidationSnapshot } from "./memory-consolidate";
import { useMemorySort } from "./memory-sort";
import type { KnView } from "./use-kn-view";
import { entryKey, type MemoryLayerData, matchesQuery, useMemorySourceSearch } from "./use-memory-layer";

/** 记忆层（真实数据）：本项目与全局两层，支持主题分组/时间流切换、零碎记忆归并整理与快照恢复。 */

function Section({
	title,
	items,
	total,
	memory,
	onEdit,
	onPickSource,
	action,
}: {
	title: string;
	items: readonly MemoryEntryView[];
	total: number;
	memory: MemoryLayerData;
	onEdit: (entry: MemoryEntryView) => void;
	onPickSource?: (source: MemorySource) => void;
	action?: React.ReactNode;
}) {
	const t = useT();
	const { page } = memory;
	const onDelete = (entry: MemoryEntryView) => confirmDelete(t, entry, page.remove);
	return (
		<section className="v2-kn-memory-section" aria-label={title}>
			<div className="v2-kn-memory-section-head">
				<span>{title}</span>
				{action}
			</div>
			{items.length === 0 ? (
				<p className="v2-kn-faint">{total === 0 ? t("memoryPage.empty") : t("memoryPage.noMatch")}</p>
			) : (
				<SortedMemoryList
					items={items}
					renderItem={(entry) => (
						<MemoryRow
							key={entryKey(entry)}
							entry={entry}
							bots={page.bots}
							busy={page.busy}
							onEdit={() => onEdit(entry)}
							onDelete={() => onDelete(entry)}
							onPickSource={onPickSource}
						/>
					)}
				/>
			)}
		</section>
	);
}

function confirmDelete(
	t: ReturnType<typeof useT>,
	entry: MemoryEntryView,
	remove: MemoryLayerData["page"]["remove"],
) {
	void askConfirm({
		title: t("memoryPage.v2.delete.memoryTitle", { title: entry.title }),
		body: t("memoryPage.v2.delete.memoryBody"),
		confirmLabel: t("memoryPage.v2.delete.memoryConfirm"),
		danger: true,
	}).then((ok) => {
		if (ok) void remove(entry);
	});
}

function Notice({ memory }: { memory: MemoryLayerData }) {
	const t = useT();
	const { page } = memory;
	const notice = page.notice;
	if (page.actionError) return <InlineBanner tone="err">{page.actionError}</InlineBanner>;
	if (!notice) return null;
	const { undo } = notice;
	return (
		<InlineBanner
			tone="info"
			actions={
				<>
					{undo !== null && (
						<V2Button variant="link" size="xs" disabled={page.busy} onClick={() => void page.undo(undo)}>
							{t("memoryPage.toast.undo")}
						</V2Button>
					)}
					<V2Button variant="link" size="xs" onClick={page.dismiss}>
						{t("memoryPage.v2.memory.dismiss")}
					</V2Button>
				</>
			}
		>
			<span>{notice.text}</span>
			{notice.noRecord && <span className="v2-kn-faint"> {t("memoryPage.toast.noRecord")}</span>}
		</InlineBanner>
	);
}

function ClearButton({ memory }: { memory: MemoryLayerData }) {
	const t = useT();
	const { cwd, page, project } = memory;
	const notes = project?.filter((entry) => entry.kind === "observation").length ?? 0;
	if (!cwd || notes === 0) return null;
	const clear = async () => {
		const ok = await askConfirm({
			title: t("memoryPage.v2.memory.clearTitle"),
			body: t("memoryPage.v2.memory.clearBody", { count: notes }),
			confirmLabel: t("memoryPage.v2.memory.clearConfirm"),
			danger: true,
		});
		if (ok) await page.clear(cwd);
	};
	return (
		<V2Button variant="link" size="xs" disabled={page.busy} onClick={() => void clear()}>
			{t("memoryPage.v2.memory.clear")}
		</V2Button>
	);
}

function Layers({
	memory,
	query,
	onEdit,
	onPickSource,
}: {
	memory: MemoryLayerData;
	query: string;
	onEdit: (e: MemoryEntryView) => void;
	onPickSource: (source: MemorySource) => void;
}) {
	const t = useT();
	const { cwd, project, global } = memory;
	const name = cwd?.split(/[\\/]/u).pop() ?? "";
	return (
		<>
			{project ? (
				<Section
					title={t("memoryPage.v2.memory.projectSection", { name, count: project.length })}
					items={project.filter((entry) => matchesQuery(entry, query))}
					total={project.length}
					memory={memory}
					onEdit={onEdit}
					onPickSource={onPickSource}
					action={<ClearButton memory={memory} />}
				/>
			) : (
				<p className="v2-kn-faint">{t("memoryPage.noProject")}</p>
			)}
			<Section
				title={t("memoryPage.v2.memory.globalSection", { count: global.length })}
				items={global.filter((entry) => matchesQuery(entry, query))}
				total={global.length}
				memory={memory}
				onEdit={onEdit}
				onPickSource={onPickSource}
			/>
		</>
	);
}

function Body({
	view,
	onEdit,
	onPickSource,
}: {
	view: KnView;
	onEdit: (e: MemoryEntryView) => void;
	onPickSource: (source: MemorySource) => void;
}) {
	const t = useT();
	const { page } = view.memory;
	if (page.loadError)
		return (
			<p className="v2-kn-memory-error" role="alert">
				{t("memoryPage.loadFailed", { error: page.loadError })}{" "}
				<button type="button" className="v2-kn-link" onClick={() => void page.reload()}>
					{t("memoryPage.retry")}
				</button>
			</p>
		);
	if (!page.entries) return <p className="v2-kn-faint">{t("memoryPage.loading")}</p>;
	return <Layers memory={view.memory} query={view.nav.query} onEdit={onEdit} onPickSource={onPickSource} />;
}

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
	useEffect(() => {
		setHasSnapshot(loadConsolidationSnapshot(memory.cwd) !== null);
	}, [memory.cwd]);
	const [sourceKind, setSourceKind] = useState<MemorySourceKind | "">("");
	const [sourceRef, setSourceRef] = useState("");
	const sourceSearch = useMemorySourceSearch(memory.cwd);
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

export function MemoryLayer({ view }: { view: KnView }) {
	const t = useT();
	const memory = view.memory;
	const st = useMemoryLayerState(memory);
	const allEntries = [...(memory.project ?? []), ...memory.global];
	return (
		<>
			<MemoryLayerBar
				total={memory.total}
				busy={memory.page.busy}
				ready={Boolean(memory.page.entries)}
				viewMode={st.viewMode}
				hasSnapshot={st.hasSnapshot}
				restoring={st.restoring}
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
			<Notice memory={memory} />
			{st.sourceSearch.error && (
				<p className="v2-kn-memory-error" role="alert">
					{st.sourceSearch.error}
				</p>
			)}
			{st.sourceSearch.activeQuery && st.sourceSearch.results !== null ? (
				<Section
					title={t("memoryPage.v2.memory.sourceResultsTitle", {
						ref: st.sourceSearch.activeQuery.ref,
						count: st.sourceSearch.results.length,
					})}
					items={st.sourceSearch.results}
					total={st.sourceSearch.results.length}
					memory={memory}
					onEdit={(entry) => st.setEditor({ kind: "edit", entry })}
					onPickSource={st.pickSource}
					action={
						<button type="button" className="v2-kn-link" onClick={st.clearSource}>
							{t("memoryPage.v2.memory.sourceClear")}
						</button>
					}
				/>
			) : (
				<Body
					view={view}
					onEdit={(entry) => st.setEditor({ kind: "edit", entry })}
					onPickSource={st.pickSource}
				/>
			)}
			<MemoryLayerModals memory={memory} st={st} allEntries={allEntries} />
		</>
	);
}
