import {
	MEMORY_SOURCE_KINDS,
	type MemoryEntryView,
	type MemorySource,
	type MemorySourceKind,
} from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { askConfirm } from "../confirm-store";
import { ListHint } from "./KnParts";
import { MemoryEditor, type MemoryEditorMode } from "./MemoryEditor";
import { MemoryRow } from "./MemoryRow";
import { MemorySortBar, SortedMemoryList } from "./MemorySortBar";
import type { KnView } from "./use-kn-view";
import { entryKey, type MemoryLayerData, matchesQuery, useMemorySourceSearch } from "./use-memory-layer";

/** 记忆层（真实数据）：本项目与全局两层，按页内搜索过滤；记一条 / 改 / 删，改动后给可点的撤销，清空本项目自动记录。 */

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
							onDelete={() => confirmDelete(t, entry, page.remove)}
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

/** 改动后的一行提示：文字 + 撤销；没留下记录时说明没法撤销。 */
function Notice({ memory }: { memory: MemoryLayerData }) {
	const t = useT();
	const { page } = memory;
	const notice = page.notice;
	if (page.actionError)
		return (
			<p className="v2-kn-memory-error" role="alert">
				{page.actionError}
			</p>
		);
	if (!notice) return null;
	const { undo } = notice;
	return (
		<div className="v2-kn-memory-notice" role="status">
			<span>{notice.text}</span>
			{notice.noRecord && <span className="v2-kn-faint">{t("memoryPage.toast.noRecord")}</span>}
			{undo !== null && (
				<button
					type="button"
					className="v2-kn-link"
					disabled={page.busy}
					onClick={() => void page.undo(undo)}
				>
					{t("memoryPage.toast.undo")}
				</button>
			)}
			<button type="button" className="v2-kn-link" onClick={page.dismiss}>
				{t("memoryPage.v2.memory.dismiss")}
			</button>
		</div>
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
		<button type="button" className="v2-kn-link" disabled={page.busy} onClick={() => void clear()}>
			{t("memoryPage.v2.memory.clear")}
		</button>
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

function SourceFilterBar({
	sourceKind,
	sourceRef,
	loading,
	hasActive,
	onKindChange,
	onRefChange,
	onSubmit,
	onClear,
}: {
	sourceKind: MemorySourceKind | "";
	sourceRef: string;
	loading: boolean;
	hasActive: boolean;
	onKindChange: (kind: MemorySourceKind | "") => void;
	onRefChange: (ref: string) => void;
	onSubmit: () => void;
	onClear: () => void;
}) {
	const t = useT();
	return (
		<form
			className="v2-kn-source-filter"
			data-testid="v2-kn-source-filter"
			onSubmit={(e) => {
				e.preventDefault();
				onSubmit();
			}}
		>
			<select
				className="v2-kn-source-select"
				aria-label={t("memoryPage.v2.memory.sourceKindLabel")}
				value={sourceKind}
				onChange={(e) => onKindChange(e.target.value as MemorySourceKind | "")}
			>
				<option value="">{t("memoryPage.v2.memory.sourceKindAll")}</option>
				{MEMORY_SOURCE_KINDS.map((k) => (
					<option key={k} value={k}>
						{t(`memoryPage.v2.memory.sourceKind.${k}`)}
					</option>
				))}
			</select>
			<input
				type="text"
				className="v2-kn-source-input"
				value={sourceRef}
				placeholder={t("memoryPage.v2.memory.sourceFilterPlaceholder")}
				onChange={(e) => onRefChange(e.target.value)}
			/>
			<button
				type="submit"
				className="v2-cap-btn is-small"
				disabled={loading || !sourceRef.trim()}
				data-testid="v2-kn-source-search-btn"
			>
				{t("memoryPage.v2.memory.sourceSearch")}
			</button>
			{hasActive && (
				<button type="button" className="v2-kn-link" onClick={onClear}>
					{t("memoryPage.v2.memory.sourceClear")}
				</button>
			)}
		</form>
	);
}

function SourceResultsOrBody({
	view,
	sourceSearch,
	onEdit,
	onPickSource,
	onClearSource,
}: {
	view: KnView;
	sourceSearch: ReturnType<typeof useMemorySourceSearch>;
	onEdit: (entry: MemoryEntryView) => void;
	onPickSource: (source: MemorySource) => void;
	onClearSource: () => void;
}) {
	const t = useT();
	if (sourceSearch.activeQuery && sourceSearch.results !== null) {
		return (
			<Section
				title={t("memoryPage.v2.memory.sourceResultsTitle", {
					ref: sourceSearch.activeQuery.ref,
					count: sourceSearch.results.length,
				})}
				items={sourceSearch.results}
				total={sourceSearch.results.length}
				memory={view.memory}
				onEdit={onEdit}
				onPickSource={onPickSource}
				action={
					<button type="button" className="v2-kn-link" onClick={onClearSource}>
						{t("memoryPage.v2.memory.sourceClear")}
					</button>
				}
			/>
		);
	}
	return <Body view={view} onEdit={onEdit} onPickSource={onPickSource} />;
}

export function MemoryLayer({ view }: { view: KnView }) {
	const t = useT();
	const memory = view.memory;
	const [editor, setEditor] = useState<MemoryEditorMode | null>(null);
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
	return (
		<>
			<div className="v2-kn-memory-bar">
				<ListHint
					text={t("memoryPage.v2.memory.hint")}
					count={t("memoryPage.v2.memory.count", { count: memory.total })}
				/>
				<button
					type="button"
					className="v2-cap-btn is-small"
					disabled={memory.page.busy || !memory.page.entries}
					onClick={() => setEditor({ kind: "create", projectAvailable: memory.project !== null })}
				>
					{t("memoryPage.v2.memory.add")}
				</button>
			</div>
			<MemorySortBar />
			<SourceFilterBar
				sourceKind={sourceKind}
				sourceRef={sourceRef}
				loading={sourceSearch.loading}
				hasActive={Boolean(sourceSearch.activeQuery)}
				onKindChange={setSourceKind}
				onRefChange={setSourceRef}
				onSubmit={() => runSourceSearch(sourceKind, sourceRef)}
				onClear={clearSource}
			/>
			<Notice memory={memory} />
			{sourceSearch.error && (
				<p className="v2-kn-memory-error" role="alert">
					{sourceSearch.error}
				</p>
			)}
			<SourceResultsOrBody
				view={view}
				sourceSearch={sourceSearch}
				onEdit={(entry) => setEditor({ kind: "edit", entry })}
				onPickSource={pickSource}
				onClearSource={clearSource}
			/>
			{editor && (
				<MemoryEditor
					mode={editor}
					busy={memory.page.busy}
					onClose={close}
					onCreate={(input) => after(memory.page.create(input))}
					onEdit={(entry, patch) => after(memory.page.edit(entry, patch))}
				/>
			)}
		</>
	);
}
