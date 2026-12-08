import type { MemoryEntryView, MemorySource } from "@drone/shared";
import { useI18nStore, useT } from "../../i18n";
import { localizeRuntimeMessage } from "../../i18n/localize-runtime-message";
import { askConfirm } from "../confirm-store";
import { InlineBanner, V2Button } from "../primitives";
import { MemoryRow } from "./MemoryRow";
import { SortedMemoryList } from "./MemorySortBar";
import type { KnView } from "./use-kn-view";
import { entryKey, type MemoryLayerData, matchesQuery } from "./use-memory-layer";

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

export function MemorySection({
	title,
	items,
	total,
	memory,
	selectedKey,
	onSelect,
	onEdit,
	onPickSource,
	action,
}: {
	title: string;
	items: readonly MemoryEntryView[];
	total: number;
	memory: MemoryLayerData;
	selectedKey?: string | null;
	onSelect?: (entry: MemoryEntryView) => void;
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
							selected={selectedKey === entryKey(entry)}
							onSelect={onSelect ? () => onSelect(entry) : undefined}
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

export function MemoryNotice({ memory }: { memory: MemoryLayerData }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { page } = memory;
	const notice = page.notice;
	if (page.actionError)
		return <InlineBanner tone="err">{localizeRuntimeMessage(page.actionError, language)}</InlineBanner>;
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

function MemoryLayers({
	memory,
	query,
	selectedKey,
	onSelect,
	onEdit,
	onPickSource,
}: {
	memory: MemoryLayerData;
	query: string;
	selectedKey: string | null;
	onSelect: (e: MemoryEntryView) => void;
	onEdit: (e: MemoryEntryView) => void;
	onPickSource: (source: MemorySource) => void;
}) {
	const t = useT();
	const { cwd, project, global } = memory;
	const name = cwd?.split(/[\\/]/u).pop() ?? "";
	return (
		<>
			{project ? (
				<MemorySection
					title={t("memoryPage.v2.memory.projectSection", { name, count: project.length })}
					items={project.filter((entry) => matchesQuery(entry, query))}
					total={project.length}
					memory={memory}
					selectedKey={selectedKey}
					onSelect={onSelect}
					onEdit={onEdit}
					onPickSource={onPickSource}
					action={<ClearButton memory={memory} />}
				/>
			) : (
				<p className="v2-kn-faint">{t("memoryPage.noProject")}</p>
			)}
			<MemorySection
				title={t("memoryPage.v2.memory.globalSection", { count: global.length })}
				items={global.filter((entry) => matchesQuery(entry, query))}
				total={global.length}
				memory={memory}
				selectedKey={selectedKey}
				onSelect={onSelect}
				onEdit={onEdit}
				onPickSource={onPickSource}
			/>
		</>
	);
}

export function MemoryBody({
	view,
	onEdit,
	onPickSource,
}: {
	view: KnView;
	onEdit: (e: MemoryEntryView) => void;
	onPickSource: (source: MemorySource) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { page } = view.memory;
	const selectedKey = view.inspectedMemory ? entryKey(view.inspectedMemory) : null;
	if (page.loadError)
		return (
			<p className="v2-kn-memory-error" role="alert">
				{t("memoryPage.loadFailed", { error: localizeRuntimeMessage(page.loadError, language) })}{" "}
				<button type="button" className="v2-kn-link" onClick={() => void page.reload()}>
					{t("memoryPage.retry")}
				</button>
			</p>
		);
	if (!page.entries) return <p className="v2-kn-faint">{t("memoryPage.loading")}</p>;
	return (
		<MemoryLayers
			memory={view.memory}
			query={view.nav.query}
			selectedKey={selectedKey}
			onSelect={view.selectMemory}
			onEdit={onEdit}
			onPickSource={onPickSource}
		/>
	);
}
