import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	MemoryCreateInput,
	MemoryEditPatch,
	MemoryEntryRef,
	MemoryEntryView,
	MemorySourceQuery,
	MemoryUndoTarget,
} from "@drone/shared";
import { normalizeHostAlias } from "../extensions/ask-user-memory-proposal";
import type {
	PiCoreEntry,
	PiCoreLocation,
	PiCoreRevision,
	PiCoreSource,
} from "../extensions/pi-core-library";
import { authorKind, botIdOf, type MemoryAuthor, type MemoryClaim, USER_AUTHOR } from "../memory/author";
import { projectLayerAvailable } from "../memory/placement";
import { hasLockedFrontmatter, isSafeMemoryEntryFile } from "./memory-fallback-fs";
import { resolveGlobalMemoryDir } from "./memory-global-dir";

export interface MemoryUserPortOptions {
	readonly agentDir?: () => string;
	readonly globalMemoryDir?: () => string;
}

export type MemoryEntryViewWithMeta = MemoryEntryView & {
	host?: string;
	editedByUser?: boolean;
	locked?: boolean;
};

export interface MemoryEntriesWithMeta {
	projectAvailable: boolean;
	project: MemoryEntryViewWithMeta[] | null;
	global: MemoryEntryViewWithMeta[];
}

export type MemoryCreateInputWithHost = MemoryCreateInput & { host?: string };
export type MemoryEditPatchWithHost = MemoryEditPatch & { host?: string };

/** Both layers use the public pi-core library, acting as the user. */
export interface MemoryUserPort {
	entries(cwd: string | null): Promise<MemoryEntriesWithMeta>;
	create(
		cwd: string | null,
		input: MemoryCreateInputWithHost,
	): Promise<{ ref: MemoryEntryRef; revisionId?: number }>;
	edit(
		cwd: string | null,
		ref: MemoryEntryRef,
		patch: MemoryEditPatchWithHost,
	): Promise<{ revisionId?: number }>;
	delete(cwd: string | null, ref: MemoryEntryRef): Promise<{ removed: boolean; revisionId?: number }>;
	undo(cwd: string | null, target: MemoryUndoTarget): Promise<{ revisionId?: number }>;
	findBySource(cwd: string | null, query: MemorySourceQuery): Promise<MemoryEntryViewWithMeta[]>;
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

function resolveEntryLocked(entry: PiCoreEntry, dir?: string): boolean | undefined {
	if (typeof entry.locked === "boolean") return entry.locked;
	if (!dir || !isSafeMemoryEntryFile(entry.file)) return undefined;
	const full = join(dir, entry.file);
	const st = lstatSync(full, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
	try {
		return hasLockedFrontmatter(readFileSync(full, "utf8"));
	} catch {
		return undefined;
	}
}

function locationDir(location: PiCoreLocation): string | undefined {
	if (location.layer === "global") return location.globalDir ?? undefined;
	return location.projectPath ? join(location.projectPath, ".pi", "pi-core", "memory") : undefined;
}

/** 时间与“用户改过”取自 pi-core 的改动记录（文件头没有时间字段）。 */
function fileView(
	layer: "project" | "global",
	entry: PiCoreEntry,
	history: PiCoreRevision[],
	dir?: string,
): MemoryEntryViewWithMeta {
	const own = history.filter((revision) => revision.file === entry.file);
	const created = own.find((revision) => revision.action === "save" && revision.before === null);
	const updated = own.findLast((revision) => revision.action !== "forget");
	const userEdited =
		entry.editedByUser === true ||
		own.some(
			(revision) => revision.actor === USER_AUTHOR && revision.action === "save" && revision.before !== null,
		);
	const host = entry.type === "reference" ? normalizeHostAlias(entry.host) : undefined;
	const locked = resolveEntryLocked(entry, dir);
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
		userEdited,
		editedByUser: userEdited,
		...(locked ? { locked: true } : {}),
		...(host ? { host } : {}),
		...(created ? { createdAt: Date.parse(created.at) } : {}),
		...(updated ? { updatedAt: Date.parse(updated.at) } : {}),
		...(entry.sources?.length ? { sources: entry.sources } : {}),
	};
}

function locate(
	layer: "project" | "global",
	cwd: string | null,
	resolveGlobalDir: () => string,
): PiCoreLocation {
	if (layer === "global") return { layer, globalDir: resolveGlobalDir() };
	if (!cwd || !projectLayerAvailable(cwd)) throw new Error("This folder has no project memory layer");
	return { layer, projectPath: cwd };
}

const receipt = (change: { revisionId: number }) => ({ revisionId: change.revisionId });

async function createEntry(
	piCore: PiCoreSource,
	cwd: string | null,
	input: MemoryCreateInputWithHost,
	resolveGlobalDir: () => string,
): Promise<{ ref: MemoryEntryRef; revisionId?: number }> {
	const type = input.type ?? "project";
	const host = type === "reference" ? normalizeHostAlias(input.host) : undefined;
	const change = (await piCore.lib()).saveMemoryAsUser(locate(input.layer, cwd, resolveGlobalDir), {
		type,
		name: input.title,
		description: input.description?.trim() || input.title,
		body: input.body,
		claim: input.claim,
		...(host ? { host } : {}),
		...(input.sources?.length ? { sources: input.sources } : {}),
	});
	return { ref: { layer: input.layer, kind: "file", file: change.file }, ...receipt(change) };
}

async function findEntriesBySource(
	piCore: PiCoreSource,
	cwd: string | null,
	query: MemorySourceQuery,
	resolveGlobalDir: () => string,
): Promise<MemoryEntryViewWithMeta[]> {
	const lib = await piCore.lib();
	const results: MemoryEntryViewWithMeta[] = [];
	const searchLayer = (layer: "project" | "global") => {
		const location = locate(layer, cwd, resolveGlobalDir);
		const dir = locationDir(location);
		const { revisions } = lib.memoryHistory(location);
		for (const entry of lib.findMemoriesBySource(location, query).matches) {
			results.push(fileView(layer, entry, revisions, dir));
		}
	};
	if (cwd !== null && projectLayerAvailable(cwd)) searchLayer("project");
	searchLayer("global");
	return results;
}

function resolveEditHost(entry: PiCoreEntry, patch: MemoryEditPatchWithHost): string | undefined {
	if (entry.type !== "reference") return undefined;
	return patch.host === "" ? "" : normalizeHostAlias(patch.host ?? entry.host);
}

export function createMemoryUserPort(
	piCore: PiCoreSource,
	options: MemoryUserPortOptions = {},
): MemoryUserPort {
	const resolveGlobalDir = () =>
		options.globalMemoryDir?.() ?? resolveGlobalMemoryDir({ agentDir: options.agentDir?.() });
	const layerViews = async (layer: "project" | "global", cwd: string | null) => {
		const lib = await piCore.lib();
		const location = locate(layer, cwd, resolveGlobalDir);
		const dir = locationDir(location);
		const { revisions } = lib.memoryHistory(location);
		const files = lib.listMemories(location).entries.map((entry) => fileView(layer, entry, revisions, dir));
		return files;
	};
	const saveFile = async (
		cwd: string | null,
		ref: Extract<MemoryEntryRef, { kind: "file" }>,
		patch: MemoryEditPatchWithHost,
	) => {
		const lib = await piCore.lib();
		const location = locate(ref.layer, cwd, resolveGlobalDir);
		const entry = lib.listMemories(location).entries.find((item) => item.file === ref.file);
		if (!entry) throw new Error(`No such memory entry: ${ref.file}`);
		const claim = patch.claim ?? entry.claim ?? undefined;
		const sources = patch.sources ?? entry.sources;
		const host = resolveEditHost(entry, patch);
		return receipt(
			lib.saveMemoryAsUser(location, {
				file: ref.file,
				type: entry.type,
				name: patch.title ?? entry.name,
				description: patch.description ?? entry.description,
				body: patch.body ?? entry.body,
				...(claim ? { claim } : {}),
				...(host !== undefined ? { host } : {}),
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
		create: (cwd, input) => createEntry(piCore, cwd, input, resolveGlobalDir),
		edit: async (cwd, ref, patch) => {
			if (ref.kind !== "file") throw new Error("Observation IDs were retired. Refresh the memory list.");
			return saveFile(cwd, ref, patch);
		},
		delete: async (cwd, ref) => {
			if (ref.kind !== "file") return { removed: false };
			const change = (await piCore.lib()).forgetMemoryAsUser(
				locate(ref.layer, cwd, resolveGlobalDir),
				ref.file,
			);
			return change ? { removed: true, ...receipt(change) } : { removed: false };
		},
		undo: async (cwd, target) => {
			if (target.kind !== "file") throw new Error(`memory-revision-not-found: ${target.revisionId}`);
			return receipt(
				(await piCore.lib()).undoMemoryRevision(
					locate(target.layer, cwd, resolveGlobalDir),
					target.revisionId,
				),
			);
		},
		findBySource: (cwd, query) => findEntriesBySource(piCore, cwd, query, resolveGlobalDir),
	};
}
