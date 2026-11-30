import type { MemoryEntries, MemoryEntryView } from "@drone/shared";
import { type ReactNode, useState } from "react";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { Button } from "../ui/Button";
import { PageHeader, PageShell } from "../ui/PageHeader";
import { MemoryClearConfirm } from "./MemoryClearConfirm";
import { MemoryEntryItem } from "./MemoryEntryItem";
import { MemoryFilterBar } from "./MemoryFilters";
import { MemoryRevisionList } from "./MemoryRevisionList";
import { type MemoryFilters, matchesFilters, NO_FILTERS } from "./memory-format";
import { type MemoryNotice, useMemoryPage } from "./use-memory-page";

type Page = ReturnType<typeof useMemoryPage>;

function LayerSection({
	title,
	items,
	total,
	page,
	action,
}: {
	title: string;
	items: readonly MemoryEntryView[];
	total: number;
	page: Page;
	action?: ReactNode;
}) {
	const t = useT();
	return (
		<section className="mt-5" aria-label={title}>
			<div className="flex flex-wrap items-center gap-2">
				<h2 className="text-[14px] font-semibold text-ink">{title}</h2>
				<span className="ml-auto">{action}</span>
			</div>
			{items.length === 0 ? (
				<p className="mt-1 text-[12px] text-ink-faint">
					{total === 0 ? t("memoryPage.empty") : t("memoryPage.noMatch")}
				</p>
			) : (
				<ul className="mt-2 space-y-2">
					{items.map((entry) => (
						<MemoryEntryItem
							key={`${entry.ref.layer}:${entry.ref.kind}:${entry.ref.kind === "file" ? entry.ref.file : entry.ref.id}`}
							entry={entry}
							bots={page.bots}
							busy={page.busy}
							onEdit={(patch) => page.edit(entry, patch)}
							onDelete={() => void page.remove(entry)}
						/>
					))}
				</ul>
			)}
		</section>
	);
}

/** 改动后的提示条：可点的撤销；没留下改动记录时说明没法撤销。 */
function NoticeBar({ notice, page }: { notice: MemoryNotice; page: Page }) {
	const t = useT();
	const { revisionId } = notice;
	return (
		<div
			className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-[12px]"
			role="status"
		>
			<span className="text-ink-2">{notice.text}</span>
			{notice.noRecord && <span className="text-ink-faint">{t("memoryPage.toast.noRecord")}</span>}
			{revisionId !== null && (
				<Button size="sm" variant="secondary" disabled={page.busy} onClick={() => void page.undo(revisionId)}>
					{t("memoryPage.toast.undo")}
				</Button>
			)}
		</div>
	);
}

function Layers({ entries, cwd, page }: { entries: MemoryEntries; cwd: string | null; page: Page }) {
	const t = useT();
	const [filters, setFilters] = useState<MemoryFilters>(NO_FILTERS);
	const [confirming, setConfirming] = useState(false);
	const project = cwd && entries.projectAvailable ? entries.project : null;
	const all = [...(project ?? []), ...entries.global];
	const notes = project?.filter((entry) => entry.kind === "observation").length ?? 0;
	const clearButton = (
		<Button
			size="sm"
			variant="secondary"
			tone="danger"
			disabled={page.busy || notes === 0}
			onClick={() => setConfirming(true)}
		>
			{t("memoryPage.clear.button")}
		</Button>
	);
	return (
		<>
			{!project && (
				<p
					className="mt-3 rounded-lg border border-border bg-surface px-3 py-2 text-[12px] text-ink-dim"
					role="note"
				>
					{t("memoryPage.noProject")}
				</p>
			)}
			<div className="mt-4">
				<MemoryFilterBar
					filters={filters}
					entries={all}
					bots={page.bots}
					projectAvailable={!!project}
					onChange={setFilters}
				/>
			</div>
			{project && cwd && confirming && (
				<MemoryClearConfirm
					count={notes}
					busy={page.busy}
					onCancel={() => setConfirming(false)}
					onConfirm={() => {
						setConfirming(false);
						void page.clear(cwd);
					}}
				/>
			)}
			{project && cwd && filters.layer !== "global" && (
				<LayerSection
					title={t("memoryPage.layer.project", { name: cwd.split(/[\\/]/u).pop() ?? cwd })}
					items={project.filter((entry) => matchesFilters(entry, filters))}
					total={project.length}
					page={page}
					action={clearButton}
				/>
			)}
			{filters.layer !== "project" && (
				<LayerSection
					title={t("memoryPage.layer.global")}
					items={entries.global.filter((entry) => matchesFilters(entry, filters))}
					total={entries.global.length}
					page={page}
				/>
			)}
		</>
	);
}

/** 左侧导航「记忆」页：两层记忆的每一条（谁记的、事实还是判断、什么时候），改、删、撤销、清空。 */
export function MemoryView() {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const page = useMemoryPage(cwd);
	return (
		<PageShell testId="memory-view">
			<PageHeader title={t("memoryPage.title")} description={t("memoryPage.subtitle")} />
			{page.notice && <NoticeBar notice={page.notice} page={page} />}
			{page.actionError && (
				<p className="mt-3 rounded-lg bg-err/10 px-3 py-2 text-[12px] text-err" role="alert">
					{page.actionError}
				</p>
			)}
			{page.loadError && (
				<div className="mt-3 flex items-center gap-2 text-[12px] text-err" role="alert">
					{t("memoryPage.loadFailed", { error: page.loadError })}
					<Button size="sm" onClick={() => void page.reload()}>
						{t("memoryPage.retry")}
					</Button>
				</div>
			)}
			{page.entries ? (
				<Layers entries={page.entries} cwd={cwd} page={page} />
			) : (
				!page.loadError && <p className="mt-3 text-[12px] text-ink-faint">{t("memoryPage.loading")}</p>
			)}
			<MemoryRevisionList
				revisions={page.revisions.items}
				total={page.revisions.total}
				entries={page.entries}
				bots={page.bots}
				busy={page.busy}
				onUndo={(id) => void page.undo(id)}
				onMore={() => void page.loadMore()}
			/>
		</PageShell>
	);
}
