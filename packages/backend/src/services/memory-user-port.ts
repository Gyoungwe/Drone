import type {
	MemoryCreateInput,
	MemoryEditPatch,
	MemoryEntries,
	MemoryEntryRef,
	MemoryEntryView,
	MemorySourceQuery,
	MemoryUndoTarget,
} from "@drone/shared";
import type {
	PiCoreEntry,
	PiCoreLocation,
	PiCoreRevision,
	PiCoreSource,
} from "../extensions/pi-core-library";
import { authorKind, botIdOf, type MemoryAuthor, type MemoryClaim, USER_AUTHOR } from "../memory/author";
import type { MemoryLedger } from "../memory/ledger";
import { projectLayerAvailable } from "../memory/placement";
import type { MemoryHit } from "../memory/store";
import { undoRevision } from "../memory/undo";

/**
 * 记忆栏的用户操作：文件型条目（两层）读写都走 pi-core 库（与它的 `memory_save` 同一份文件，
 * 改动记作用户）；观察记忆仍归宿主（MemoryStore + 改动记录）。操作者固定是用户：只从主窗口主框架经 IPC 进来。
 */
export interface MemoryUserPort {
	entries(cwd: string | null): Promise<MemoryEntries>;
	create(cwd: string | null, input: MemoryCreateInput): Promise<{ ref: MemoryEntryRef; revisionId?: number }>;
	edit(cwd: string | null, ref: MemoryEntryRef, patch: MemoryEditPatch): Promise<{ revisionId?: number }>;
	delete(cwd: string | null, ref: MemoryEntryRef): Promise<{ removed: boolean; revisionId?: number }>;
	undo(cwd: string | null, target: MemoryUndoTarget): Promise<{ revisionId?: number }>;
	findBySource(cwd: string | null, query: MemorySourceQuery): Promise<MemoryEntryView[]>;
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

/** 时间与“用户改过”取自 pi-core 的改动记录（文件头没有时间字段）。 */
function fileView(
	layer: "project" | "global",
	entry: PiCoreEntry,
	history: PiCoreRevision[],
): MemoryEntryView {
	const own = history.filter((revision) => revision.file === entry.file);
	const created = own.find((revision) => revision.action === "save" && revision.before === null);
	const updated = own.filter((revision) => revision.action !== "forget").at(-1);
	return {
		ref: { layer, kind: "file", file: entry.file },
		layer,
		kind: "file",
		title: entry.name,
		description: entry.description,
		body: entry.body,
		type: entry.type,
		...provenance(entry.author, entry.claim),
		externallyModified: entry.externallyModified,
		userEdited: own.some(
			(revision) => revision.actor === USER_AUTHOR && revision.action === "save" && revision.before !== null,
		),
		...(created ? { createdAt: Date.parse(created.at) } : {}),
		...(updated ? { updatedAt: Date.parse(updated.at) } : {}),
		...(entry.sources?.length ? { sources: entry.sources } : {}),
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

function locate(layer: "project" | "global", cwd: string | null): PiCoreLocation {
	if (layer === "global") return { layer };
	if (!cwd || !projectLayerAvailable(cwd)) throw new Error("This folder has no project memory layer");
	return { layer, projectPath: cwd };
}

const receipt = (change: { revisionId: number }) => ({ revisionId: change.revisionId });

async function createEntry(
	ledger: MemoryLedger,
	piCore: PiCoreSource,
	cwd: string | null,
	input: MemoryCreateInput,
): Promise<{ ref: MemoryEntryRef; revisionId?: number }> {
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
	const change = (await piCore.lib()).saveMemoryAsUser(locate(input.layer, cwd), {
		type: input.type ?? "project",
		name: input.title,
		description: input.description?.trim() || input.title,
		body: input.body,
		claim: input.claim,
		...(input.sources?.length ? { sources: input.sources } : {}),
	});
	return { ref: { layer: input.layer, kind: "file", file: change.file }, ...receipt(change) };
}

async function findEntriesBySource(
	piCore: PiCoreSource,
	cwd: string | null,
	query: MemorySourceQuery,
): Promise<MemoryEntryView[]> {
	const lib = await piCore.lib();
	const results: MemoryEntryView[] = [];
	const searchLayer = (layer: "project" | "global") => {
		const location = locate(layer, cwd);
		const { revisions } = lib.memoryHistory(location);
		for (const entry of lib.findMemoriesBySource(location, query).matches) {
			results.push(fileView(layer, entry, revisions));
		}
	};
	if (cwd !== null && projectLayerAvailable(cwd)) searchLayer("project");
	searchLayer("global");
	return results;
}

export function createMemoryUserPort(ledger: MemoryLedger, piCore: PiCoreSource): MemoryUserPort {
	const observations = (layer: "project" | "global", cwd: string | null) => {
		const edited = ledger.revisions.userEdited(ledger.projectIdFor(layer, cwd));
		return ledger
			.observations(layer, cwd)
			.map((hit) => observationView(hit, edited.has(`observation:${hit.id}`)));
	};
	const layerViews = async (layer: "project" | "global", cwd: string | null) => {
		const lib = await piCore.lib();
		const location = locate(layer, cwd);
		const { revisions } = lib.memoryHistory(location);
		const files = lib.listMemories(location).entries.map((entry) => fileView(layer, entry, revisions));
		return [...files, ...observations(layer, cwd)];
	};
	const saveFile = async (
		cwd: string | null,
		ref: Extract<MemoryEntryRef, { kind: "file" }>,
		patch: MemoryEditPatch,
	) => {
		const lib = await piCore.lib();
		const location = locate(ref.layer, cwd);
		const entry = lib.listMemories(location).entries.find((item) => item.file === ref.file);
		if (!entry) throw new Error(`No such memory entry: ${ref.file}`);
		const claim = patch.claim ?? entry.claim ?? undefined;
		const sources = patch.sources ?? entry.sources;
		return receipt(
			lib.saveMemoryAsUser(location, {
				file: ref.file,
				type: entry.type,
				name: patch.title ?? entry.name,
				description: patch.description ?? entry.description,
				body: patch.body ?? entry.body,
				...(claim ? { claim } : {}),
				...(sources?.length ? { sources } : {}),
			}),
		);
	};
	return {
		entries: async (cwd) => {
			const projectAvailable = cwd !== null && projectLayerAvailable(cwd);
			return {
				projectAvailable,
				project: projectAvailable ? await layerViews("project", cwd) : null,
				global: await layerViews("global", cwd),
			};
		},
		create: (cwd, input) => createEntry(ledger, piCore, cwd, input),
		edit: async (cwd, ref, patch) =>
			ref.kind === "file"
				? saveFile(cwd, ref, patch)
				: ledger.editObservation(USER_AUTHOR, ref.layer, cwd, ref.id, patch),
		delete: async (cwd, ref) => {
			if (ref.kind === "observation") return ledger.deleteObservation(USER_AUTHOR, ref.layer, cwd, ref.id);
			const change = (await piCore.lib()).forgetMemoryAsUser(locate(ref.layer, cwd), ref.file);
			return change ? { removed: true, ...receipt(change) } : { removed: false };
		},
		undo: async (cwd, target) =>
			target.kind === "observation"
				? undoRevision(ledger, USER_AUTHOR, cwd, target.revisionId)
				: receipt((await piCore.lib()).undoMemoryRevision(locate(target.layer, cwd), target.revisionId)),
		findBySource: (cwd, query) => findEntriesBySource(piCore, cwd, query),
	};
}
