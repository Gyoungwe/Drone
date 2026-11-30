import type {
	MemoryCreateInput,
	MemoryEditPatch,
	MemoryEntries,
	MemoryEntryRef,
	MemoryEntryView,
	MemoryRevisionPage,
} from "@drone/shared";
import { authorKind, botIdOf, type MemoryAuthor, type MemoryClaim, USER_AUTHOR } from "../memory/author";
import type { MemoryFileView, MemoryLedger } from "../memory/ledger";
import { projectLayerAvailable } from "../memory/placement";
import type { MemoryHit } from "../memory/store";
import { clearProjectMemory, revisionPage, undoRevision } from "../memory/undo";

/**
 * 记忆页的用户操作（T661）：列两层的全部条目，用户改、删任何一条，改动记录分页，撤销，清空。
 * 操作者固定是用户：这些方法只从主窗口主框架经 IPC 进来（desktop/main/ipc/memory.ts），
 * 模型工具与插件没有通往这里的路径。
 */
export interface MemoryUserPort {
	entries(cwd: string | null): MemoryEntries;
	create(cwd: string | null, input: MemoryCreateInput): { ref: MemoryEntryRef; revisionId?: number };
	edit(cwd: string | null, ref: MemoryEntryRef, patch: MemoryEditPatch): { revisionId?: number };
	delete(cwd: string | null, ref: MemoryEntryRef): { removed: boolean; revisionId?: number };
	revisions(cwd: string | null, page: { offset?: number; limit?: number }): MemoryRevisionPage;
	undo(cwd: string | null, revisionId: number): { revisionId?: number };
	clearProject(cwd: string, options: { confirm: true }): { cleared: number; revisionId?: number };
}

function provenance(author: MemoryAuthor, claim: MemoryClaim | null | undefined) {
	const kind = authorKind(author);
	const botId = botIdOf(author);
	return {
		author,
		authorKind: kind,
		...(botId ? { botId } : {}),
		claim: claim ?? null,
		legacy: kind === "legacy",
		reviewAs: claim === "fact" ? ("fact" as const) : ("judgment" as const),
	};
}

/** 文件头没有时间字段，时间取自改动记录（T669）；没有记录的条目不给时间。 */
function fileView(
	entry: MemoryFileView,
	userEdited: boolean,
	times: { createdAt?: number; updatedAt?: number } = {},
): MemoryEntryView {
	return {
		ref: { layer: entry.layer, kind: "file", file: entry.file },
		layer: entry.layer,
		kind: "file",
		title: entry.name,
		description: entry.description,
		body: entry.body,
		type: entry.type,
		...provenance(entry.author ?? null, entry.claim),
		externallyModified: entry.externallyModified,
		userEdited,
		...times,
	};
}

function observationView(hit: MemoryHit, userEdited: boolean): MemoryEntryView {
	const layer = hit.layer ?? "project";
	return {
		ref: { layer, kind: "observation", id: hit.id },
		layer,
		kind: "observation",
		title: hit.title,
		description: "",
		body: hit.body,
		type: hit.kind,
		...provenance(hit.author ?? null, hit.claim),
		externallyModified: hit.externallyModified === true,
		userEdited,
		createdAt: hit.createdAt,
		...(hit.sessionId ? { sessionId: hit.sessionId } : {}),
		...(hit.promotedTo !== undefined ? { promotedTo: hit.promotedTo } : {}),
	};
}

function createEntry(
	ledger: MemoryLedger,
	cwd: string | null,
	input: MemoryCreateInput,
): { ref: MemoryEntryRef; revisionId?: number } {
	if (input.kind === "note") {
		const id = ledger.addObservation(USER_AUTHOR, input.layer, cwd, {
			title: input.title,
			body: input.body,
			claim: input.claim,
			sessionId: "user",
		});
		if (id === undefined) throw new Error("memory is turned off for this project");
		return { ref: { layer: input.layer, kind: "observation", id } };
	}
	const saved = ledger.saveFile(USER_AUTHOR, input.layer, cwd, {
		name: input.title,
		description: input.description?.trim() || input.title,
		type: input.type ?? "project",
		body: input.body,
		claim: input.claim,
	});
	return {
		ref: { layer: input.layer, kind: "file", file: saved.file },
		...(saved.revisionId ? { revisionId: saved.revisionId } : {}),
	};
}

function revisionViews(
	ledger: MemoryLedger,
	cwd: string | null,
	page: { offset?: number; limit?: number },
): MemoryRevisionPage {
	const { total, items } = revisionPage(ledger, cwd, page.offset, page.limit);
	return {
		total,
		items: items.map((row) => ({
			id: row.id,
			layer: row.layer,
			entryKind: row.entryKind,
			entryRef: row.entryRef,
			actor: row.actor,
			actorKind: authorKind(row.actor),
			action: row.action,
			at: row.at,
			undoable: row.undoable,
			notUndoableReason: row.reason,
			summary: row.summary,
			undoOf: row.undoOf,
			title: row.title,
		})),
	};
}

export function createMemoryUserPort(ledger: MemoryLedger): MemoryUserPort {
	const layerViews = (layer: "project" | "global", cwd: string | null): MemoryEntryView[] => {
		const projectId = ledger.projectIdFor(layer, cwd);
		const edited = ledger.revisions.userEdited(projectId);
		const times = ledger.revisions.fileTimes(projectId);
		const { files, observations } = ledger.entries(layer, cwd);
		return [
			...files.map((entry) => fileView(entry, edited.has(`file:${entry.file}`), times.get(entry.file))),
			...observations.map((hit) => observationView(hit, edited.has(`observation:${hit.id}`))),
		];
	};
	return {
		entries: (cwd) => {
			const projectAvailable = projectLayerAvailable(cwd);
			return {
				projectAvailable,
				project: projectAvailable ? layerViews("project", cwd) : null,
				global: layerViews("global", cwd),
			};
		},
		create: (cwd, input) => createEntry(ledger, cwd, input),
		edit: (cwd, ref, patch) =>
			ref.kind === "file"
				? ledger.editFile(USER_AUTHOR, ref.layer, cwd, ref.file, {
						...(patch.title !== undefined ? { name: patch.title } : {}),
						...(patch.description !== undefined ? { description: patch.description } : {}),
						...(patch.body !== undefined ? { body: patch.body } : {}),
						...(patch.claim !== undefined ? { claim: patch.claim } : {}),
					})
				: ledger.editObservation(USER_AUTHOR, ref.layer, cwd, ref.id, patch),
		delete: (cwd, ref) =>
			ref.kind === "file"
				? ledger.deleteFile(USER_AUTHOR, ref.layer, cwd, ref.file)
				: ledger.deleteObservation(USER_AUTHOR, ref.layer, cwd, ref.id),
		revisions: (cwd, page) => revisionViews(ledger, cwd, page),
		undo: (cwd, revisionId) => undoRevision(ledger, USER_AUTHOR, cwd, revisionId),
		clearProject: (cwd, options) => clearProjectMemory(ledger, USER_AUTHOR, cwd, options?.confirm),
	};
}
