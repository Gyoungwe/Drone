import { resolve } from "node:path";
import { MEMORY_ERROR_CODES } from "@drone/shared";
import {
	listMemoryDir,
	type MemoryEntry,
	memoryDir,
	readMemoryFile,
	removeMemoryEntry,
	restoreMemoryFile,
	serializeMemory,
	writeMemoryEntry,
} from "../project/project-memory";
import { canonicalProjectId } from "../project-id";
import {
	assertCanModify,
	canModify,
	GLOBAL_PROJECT_ID,
	type MemoryActor,
	type MemoryAuthor,
	type MemoryClaim,
	type MemoryLayer,
} from "./author";
import { editObservation, MemoryFileDigests, snapshotObservation } from "./integrity";
import { projectLayerAvailable } from "./placement";
import { MemoryRevisions, type RevisionInput, type RevisionLimits } from "./revisions";
import type { MemoryHit, MemoryStore } from "./store";

export type MemoryEntryRef =
	| { layer: MemoryLayer; kind: "file"; file: string }
	| { layer: MemoryLayer; kind: "observation"; id: number };

export interface MemoryFileView extends MemoryEntry {
	file: string;
	layer: MemoryLayer;
	externallyModified: boolean;
}

export interface MemoryLayerEntries {
	files: MemoryFileView[];
	observations: MemoryHit[];
}

export interface MemoryRemoval {
	removed: boolean;
	revisionId?: number;
}

export interface ObservationInput {
	title: string;
	body: string;
	claim?: MemoryClaim;
	sessionId: string;
}

/**
 * 记忆的经接口改动（T661）：文件型条目（项目 `.pi/memory`、全局目录）与观察，按作者校验、
 * 每次改动留一条改动记录、可撤销，并维护「被外部改过」用的内容摘要。
 * 安全性质：经接口的改动都留痕可撤销，外部改动可被发现；它挡不住绕过接口的写入。
 */
export class MemoryLedger {
	readonly revisions: MemoryRevisions;
	readonly digests: MemoryFileDigests;

	constructor(
		readonly store: MemoryStore,
		limits?: RevisionLimits,
	) {
		this.revisions = new MemoryRevisions(store.database, limits);
		this.digests = new MemoryFileDigests(store.database);
	}

	/** 层的文件目录；项目层在没有项目（或日常空间）时不可用。 */
	dirFor(layer: MemoryLayer, cwd: string | null): string {
		if (layer === "global") {
			if (!this.store.globalDir)
				throw new Error(
					`${MEMORY_ERROR_CODES.globalLayerUnavailable}: this memory store has no global folder.`,
				);
			return this.store.globalDir;
		}
		if (!projectLayerAvailable(cwd))
			throw new Error(
				`${MEMORY_ERROR_CODES.projectLayerUnavailable}: no project is open; use the global layer.`,
			);
		return memoryDir(cwd);
	}

	/** 观察的分区：全局层固定值；项目层按工作目录（日常空间的观察照旧按它的目录分区）。 */
	projectIdFor(layer: MemoryLayer, cwd: string | null): string {
		if (layer === "global") return GLOBAL_PROJECT_ID;
		if (!cwd) throw new Error(`${MEMORY_ERROR_CODES.projectLayerUnavailable}: no project is open.`);
		return canonicalProjectId(cwd);
	}

	rootOf(dir: string): string {
		return canonicalProjectId(resolve(dir));
	}

	listFiles(layer: MemoryLayer, cwd: string | null): MemoryFileView[] {
		if (layer === "global" && !this.store.globalDir) return [];
		const dir = this.dirFor(layer, cwd);
		const root = this.rootOf(dir);
		return listMemoryDir(dir).map(({ text, ...entry }) => ({
			...entry,
			layer,
			externallyModified: this.digests.externallyModified(
				root,
				entry.file,
				text,
				!!(entry.author || entry.claim),
			),
		}));
	}

	entries(layer: MemoryLayer, cwd: string | null, limit = 200): MemoryLayerEntries {
		return {
			files: this.listFiles(layer, cwd),
			observations: this.store.list(this.projectIdFor(layer, cwd), limit),
		};
	}

	private canTouch(actor: MemoryActor, layer: MemoryLayer, cwd: string | null) {
		const root = this.rootOf(this.dirFor(layer, cwd));
		return (existing: MemoryEntry & { file: string; text: string }) =>
			canModify(
				actor,
				existing.author ?? null,
				this.digests.externallyModified(
					root,
					existing.file,
					existing.text,
					!!(existing.author || existing.claim),
				),
			);
	}

	/**
	 * 写一条文件型条目：作者由调用方从会话身份得到（不收工具参数）。自己的同名条目更新；
	 * 别人的同名条目不动，另起文件名（结果里 renamed = true）。
	 */
	saveFile(
		actor: MemoryActor,
		layer: MemoryLayer,
		cwd: string | null,
		entry: Omit<MemoryEntry, "author">,
		author: MemoryAuthor = actor,
	): { file: string; renamed: boolean; revisionId?: number } {
		const dir = this.dirFor(layer, cwd);
		const written = writeMemoryEntry(
			dir,
			{ ...entry, ...(author ? { author } : {}) },
			this.canTouch(actor, layer, cwd),
		);
		this.digests.remember(this.rootOf(dir), written.file, written.after);
		const revisionId = this.revisions.record({
			...this.scope(layer, cwd, "file", written.file),
			actor,
			action: written.before === undefined ? "create" : "edit",
			before: written.before ?? null,
			after: written.after,
		});
		return { file: written.file, renamed: written.renamed, ...(revisionId ? { revisionId } : {}) };
	}

	/** 用户（或作者本人）编辑一条文件型条目：作者不变，内容按补丁改。 */
	editFile(
		actor: MemoryActor,
		layer: MemoryLayer,
		cwd: string | null,
		file: string,
		patch: Partial<Pick<MemoryEntry, "name" | "description" | "body" | "claim">>,
	): { revisionId?: number } {
		const dir = this.dirFor(layer, cwd);
		const current = this.listFiles(layer, cwd).find((entry) => entry.file === file);
		if (!current) throw new Error(`memory file not found: ${file}`);
		assertCanModify(actor, current.author ?? null, current.externallyModified, file);
		const before = readMemoryFile(dir, file) ?? null;
		const { file: _file, layer: _layer, externallyModified: _ext, ...entry } = current;
		const next: MemoryEntry = { ...entry, ...stripUndefined(patch) };
		const after = serializeMemory(next);
		restoreMemoryFile(dir, file, after);
		this.digests.remember(this.rootOf(dir), file, after);
		const revisionId = this.revisions.record({
			...this.scope(layer, cwd, "file", file),
			actor,
			action: "edit",
			before,
			after,
		});
		return revisionId ? { revisionId } : {};
	}

	removeFile(actor: MemoryActor, layer: MemoryLayer, cwd: string | null, file: string): boolean {
		return this.deleteFile(actor, layer, cwd, file).removed;
	}

	/** 删一条文件型条目，并给出这次改动的记录编号（记忆页的撤销用）。 */
	deleteFile(actor: MemoryActor, layer: MemoryLayer, cwd: string | null, file: string): MemoryRemoval {
		const dir = this.dirFor(layer, cwd);
		const current = this.listFiles(layer, cwd).find((item) => item.file === file);
		if (current) assertCanModify(actor, current.author ?? null, current.externallyModified, file);
		const before = removeMemoryEntry(dir, file, actor, this.canTouch(actor, layer, cwd));
		if (before === undefined) return { removed: false };
		this.digests.remember(this.rootOf(dir), file, null);
		const revisionId = this.revisions.record({
			...this.scope(layer, cwd, "file", file),
			actor,
			action: "delete",
			before,
			after: null,
		});
		return { removed: true, ...(revisionId ? { revisionId } : {}) };
	}

	/** bot 主动写一条观察（memory_note）或用户自己记一条。 */
	addObservation(
		actor: MemoryActor,
		layer: MemoryLayer,
		cwd: string | null,
		input: ObservationInput,
	): number | undefined {
		const projectId = this.projectIdFor(layer, cwd);
		const id = this.store.insert({
			projectId,
			sessionId: input.sessionId,
			sourceKey: `note:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
			kind: "note",
			title: input.title,
			body: input.body,
			author: actor,
			claim: input.claim ?? null,
			layer,
		});
		if (id === undefined) return undefined;
		this.revisions.record({
			...this.scope(layer, cwd, "observation", String(id)),
			actor,
			action: "create",
			before: null,
			after: snapshotObservation(this.store.database, id),
		});
		return id;
	}

	editObservation(
		actor: MemoryActor,
		layer: MemoryLayer,
		cwd: string | null,
		id: number,
		patch: { title?: string; body?: string; claim?: MemoryClaim | null },
	): { revisionId?: number } {
		const hit = this.requireObservation(layer, cwd, id);
		assertCanModify(actor, hit.author ?? null, hit.externallyModified === true, `observation m:${id}`);
		const db = this.store.database;
		const before = snapshotObservation(db, id);
		editObservation(db, id, patch);
		const revisionId = this.revisions.record({
			...this.scope(layer, cwd, "observation", String(id)),
			actor,
			action: "edit",
			before,
			after: snapshotObservation(db, id),
		});
		return revisionId ? { revisionId } : {};
	}

	removeObservation(actor: MemoryActor, layer: MemoryLayer, cwd: string | null, id: number): boolean {
		return this.deleteObservation(actor, layer, cwd, id).removed;
	}

	deleteObservation(actor: MemoryActor, layer: MemoryLayer, cwd: string | null, id: number): MemoryRemoval {
		const projectId = this.projectIdFor(layer, cwd);
		const before = snapshotObservation(this.store.database, id);
		if (!this.store.remove(projectId, id, actor)) return { removed: false };
		const revisionId = this.revisions.record({
			...this.scope(layer, cwd, "observation", String(id)),
			actor,
			action: "delete",
			before,
			after: null,
		});
		return { removed: true, ...(revisionId ? { revisionId } : {}) };
	}

	/** 外部已改过一条观察（例如标记沉淀）后补记一条改动。 */
	recordObservationChange(
		actor: MemoryActor,
		cwd: string,
		id: number,
		before: string | null,
		action: "edit" | "delete",
	): void {
		this.revisions.record({
			...this.scope("project", cwd, "observation", String(id)),
			actor,
			action,
			before,
			after: snapshotObservation(this.store.database, id),
		});
	}

	private requireObservation(layer: MemoryLayer, cwd: string | null, id: number): MemoryHit {
		const hit = this.store.find(this.projectIdFor(layer, cwd), id);
		if (!hit) throw new Error(`memory m:${id} not found in this ${layer} layer`);
		return hit;
	}

	scope(
		layer: MemoryLayer,
		cwd: string | null,
		entryKind: RevisionInput["entryKind"],
		entryRef: string,
	): Pick<RevisionInput, "layer" | "projectId" | "entryKind" | "entryRef"> {
		return { layer, projectId: this.projectIdFor(layer, cwd), entryKind, entryRef };
	}
}

function stripUndefined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

const ledgers = new WeakMap<MemoryStore, MemoryLedger>();

/** 每个观察库一份账本（改动记录与摘要表只建一次）；工具、端口与注入共用。 */
export function memoryLedger(store: MemoryStore): MemoryLedger {
	let ledger = ledgers.get(store);
	if (!ledger) {
		ledger = new MemoryLedger(store);
		ledgers.set(store, ledger);
	}
	return ledger;
}
