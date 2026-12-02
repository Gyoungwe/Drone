import type { MemoryEntryView } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { askConfirm } from "../confirm-store";
import { ListHint } from "./KnParts";
import { MemoryEditor, type MemoryEditorMode } from "./MemoryEditor";
import { MemoryRow } from "./MemoryRow";
import type { KnView } from "./use-kn-view";
import { entryKey, type MemoryLayerData, matchesQuery } from "./use-memory-layer";

/** 记忆层（真实数据）：本项目与全局两层，按页内搜索过滤；记一条 / 改 / 删，改动后给可点的撤销，清空本项目自动记录。 */

function Section({
	title,
	items,
	total,
	memory,
	onEdit,
	action,
}: {
	title: string;
	items: readonly MemoryEntryView[];
	total: number;
	memory: MemoryLayerData;
	onEdit: (entry: MemoryEntryView) => void;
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
				<div className="v2-kn-list">
					{items.map((entry) => (
						<MemoryRow
							key={entryKey(entry)}
							entry={entry}
							bots={page.bots}
							busy={page.busy}
							onEdit={() => onEdit(entry)}
							onDelete={() => void page.remove(entry)}
						/>
					))}
				</div>
			)}
		</section>
	);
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
	const { revisionId } = notice;
	return (
		<div className="v2-kn-memory-notice" role="status">
			<span>{notice.text}</span>
			{notice.noRecord && <span className="v2-kn-faint">{t("memoryPage.toast.noRecord")}</span>}
			{revisionId !== null && (
				<button
					type="button"
					className="v2-kn-link"
					disabled={page.busy}
					onClick={() => void page.undo(revisionId)}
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
}: {
	memory: MemoryLayerData;
	query: string;
	onEdit: (e: MemoryEntryView) => void;
}) {
	const t = useT();
	const { cwd, project, global } = memory;
	const name = cwd?.split(/[\\/]/u).pop() ?? "";
	return (
		<>
			{project ? (
				<Section
					title={t("memoryPage.v2.memory.projectSection", { name })}
					items={project.filter((entry) => matchesQuery(entry, query))}
					total={project.length}
					memory={memory}
					onEdit={onEdit}
					action={<ClearButton memory={memory} />}
				/>
			) : (
				<p className="v2-kn-faint">{t("memoryPage.noProject")}</p>
			)}
			<Section
				title={t("memoryPage.v2.memory.globalSection")}
				items={global.filter((entry) => matchesQuery(entry, query))}
				total={global.length}
				memory={memory}
				onEdit={onEdit}
			/>
		</>
	);
}

function Body({ view, onEdit }: { view: KnView; onEdit: (e: MemoryEntryView) => void }) {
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
	return <Layers memory={view.memory} query={view.nav.query} onEdit={onEdit} />;
}

export function MemoryLayer({ view }: { view: KnView }) {
	const t = useT();
	const memory = view.memory;
	const [editor, setEditor] = useState<MemoryEditorMode | null>(null);
	const close = () => setEditor(null);
	const after = (done: Promise<boolean>) => void done.then((ok) => ok && close());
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
			<Notice memory={memory} />
			<Body view={view} onEdit={(entry) => setEditor({ kind: "edit", entry })} />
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
