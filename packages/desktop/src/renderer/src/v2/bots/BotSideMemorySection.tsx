import type { MemoryCreateInput, MemoryEditPatch, MemoryEntries, MemoryEntryView } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { MemoryEditor, type MemoryEditorMode } from "../knowledge/MemoryEditor";
import { openKnowledgeFor } from "../knowledge/memory-target";

function entryKey(entry: MemoryEntryView): string {
	return `${entry.layer}:${entry.ref.kind === "file" ? entry.ref.file : entry.ref.id}`;
}

function entrySummary(entry: MemoryEntryView): string {
	const raw = (entry.body || entry.description || "").replaceAll(/\s+/g, " ").trim();
	return raw.length > 120 ? `${raw.slice(0, 117)}…` : raw;
}

function reportMemoryFail(error: unknown): void {
	const msg = stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));
	pushToast("error", "bots.v2.side.memoryFailed", msg);
}

function useMemoryList(cwd: string | null) {
	const [entries, setEntries] = useState<MemoryEntries | null>(null);
	const [rev, setRev] = useState(0);
	const reload = useCallback(() => setRev((n) => n + 1), []);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.memoryEntries !== "function") {
			setEntries(null);
			return;
		}
		void rev;
		pi.memoryEntries(cwd ?? "")
			.then((data) => {
				if (live) setEntries(data);
			})
			.catch(() => {
				if (live) setEntries(null);
			});
		return () => {
			live = false;
		};
	}, [cwd, rev]);
	return { entries, reload };
}

function useMemoryCrud(cwd: string | null, reload: () => void) {
	const t = useT();
	const [editor, setEditor] = useState<MemoryEditorMode | null>(null);
	const [busy, setBusy] = useState(false);
	const pi = getPi();
	const canCreate = typeof pi.memoryCreate === "function";
	const canEdit = typeof pi.memoryEdit === "function";
	const canDelete = typeof pi.memoryDelete === "function";

	const run = async (
		work: () => Promise<void>,
		toastKey: "memoryCreated" | "memorySaved" | "memoryDeleted",
	) => {
		setBusy(true);
		try {
			await work();
			setEditor(null);
			reload();
			pushToast("info", `bots.v2.side.${toastKey}`);
		} catch (error) {
			reportMemoryFail(error);
		} finally {
			setBusy(false);
		}
	};

	const onCreate = (input: MemoryCreateInput) => {
		if (canCreate) void run(() => pi.memoryCreate(cwd, input).then(() => undefined), "memoryCreated");
	};
	const onEdit = (entry: MemoryEntryView, patch: MemoryEditPatch) => {
		if (canEdit) void run(() => pi.memoryEdit(cwd, entry.ref, patch).then(() => undefined), "memorySaved");
	};
	const onDelete = async (entry: MemoryEntryView) => {
		if (!canDelete || busy) return;
		const ok = await askConfirm({
			title: t("bots.v2.side.memoryDeleteTitle"),
			body: t("bots.v2.side.memoryDeleteBody", { title: entry.title }),
			confirmLabel: t("bots.v2.side.memoryDelete"),
			danger: true,
		});
		if (ok) await run(() => pi.memoryDelete(cwd, entry.ref).then(() => undefined), "memoryDeleted");
	};

	return { editor, setEditor, busy, canCreate, canEdit, canDelete, onCreate, onEdit, onDelete };
}

function MemoryItemRow(props: {
	entry: MemoryEntryView;
	busy: boolean;
	canEdit: boolean;
	canDelete: boolean;
	onEdit: () => void;
	onDelete: () => void;
}) {
	const t = useT();
	const { entry } = props;
	const summary = entrySummary(entry);
	return (
		<li className="v2-side-row" data-testid="v2-bot-side-memory-item">
			<div className="v2-side-row-top">
				<span className="v2-side-row-title" title={entry.title}>
					{entry.title}
				</span>
				<span className="v2-side-badge">
					{t(entry.layer === "project" ? "memoryPage.layer.projectShort" : "memoryPage.layer.global")}
				</span>
			</div>
			{summary && <p className="v2-side-mem-body">{summary}</p>}
			{(props.canEdit || props.canDelete) && (
				<div className="v2-side-mem-foot">
					{props.canEdit && (
						<button type="button" className="v2-side-action" disabled={props.busy} onClick={props.onEdit}>
							{t("bots.v2.side.memoryEdit")}
						</button>
					)}
					{props.canDelete && (
						<button
							type="button"
							className="v2-side-action is-danger"
							disabled={props.busy}
							onClick={props.onDelete}
						>
							{t("bots.v2.side.memoryDelete")}
						</button>
					)}
				</div>
			)}
		</li>
	);
}

/** Bot 右侧辅助栏「记忆条目」区块：支持直接新建、编辑、删除与跳转到知识与记忆页。 */
export function BotSideMemorySection({ cwd }: { cwd: string | null }) {
	const t = useT();
	const { entries, reload } = useMemoryList(cwd);
	const crud = useMemoryCrud(cwd, reload);
	const globalEntries = entries?.global ?? [];
	const projectEntries = (entries?.projectAvailable ? entries.project : null) ?? [];
	const allEntries = [...projectEntries, ...globalEntries];

	return (
		<section className="v2-side-section" data-testid="v2-bot-side-memory">
			<div className="v2-side-head">
				<span>
					{t("bots.v2.side.memoryTitle")} <span className="v2-side-count">{allEntries.length}</span>
				</span>
				<span className="v2-side-head-actions">
					{crud.canCreate && (
						<button
							type="button"
							className="v2-side-action"
							onClick={() =>
								crud.setEditor({ kind: "create", projectAvailable: Boolean(entries?.projectAvailable) })
							}
						>
							{t("bots.v2.side.memoryAdd")}
						</button>
					)}
					<button
						type="button"
						className="v2-side-action"
						onClick={() => openKnowledgeFor(cwd ?? "", "memory")}
					>
						{t("bots.v2.side.memoryManageAll")}
					</button>
				</span>
			</div>
			<p className="v2-side-meta">
				{t("bots.v2.side.memoryCounts", { global: globalEntries.length, project: projectEntries.length })}
			</p>
			{allEntries.length > 0 ? (
				<ul className="v2-side-list">
					{allEntries.map((entry) => (
						<MemoryItemRow
							key={entryKey(entry)}
							entry={entry}
							busy={crud.busy}
							canEdit={crud.canEdit}
							canDelete={crud.canDelete}
							onEdit={() => crud.setEditor({ kind: "edit", entry })}
							onDelete={() => void crud.onDelete(entry)}
						/>
					))}
				</ul>
			) : (
				<p className="v2-side-empty">{t("bots.v2.side.memoryEmpty")}</p>
			)}
			{crud.editor && (
				<MemoryEditor
					mode={crud.editor}
					busy={crud.busy}
					onClose={() => crud.setEditor(null)}
					onCreate={crud.onCreate}
					onEdit={crud.onEdit}
				/>
			)}
		</section>
	);
}
