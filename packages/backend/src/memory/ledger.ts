import { MEMORY_ERROR_CODES } from "@drone/shared";
import { canonicalProjectId } from "../project-id";
import {
	assertCanModify,
	GLOBAL_PROJECT_ID,
	type MemoryActor,
	type MemoryClaim,
	type MemoryLayer,
} from "./author";
import { editObservation, snapshotObservation } from "./integrity";
import { MemoryRevisions, type RevisionInput, type RevisionLimits } from "./revisions";
import type { MemoryHit, MemoryStore } from "./store";

export type MemoryEntryRef =
	| { layer: MemoryLayer; kind: "file"; file: string }
	| { layer: MemoryLayer; kind: "observation"; id: number };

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
 * 观察记忆的经接口改动（T661）：按作者校验、每次改动留一条改动记录、可撤销。
 * 文件型条目（两层）归 pi-core，读写、改动记录与撤销都走它的库。
 * 安全性质：经接口的改动都留痕可撤销，外部改动可被发现；它挡不住绕过接口的写入。
 */
export class MemoryLedger {
	readonly revisions: MemoryRevisions;

	constructor(
		readonly store: MemoryStore,
		limits?: RevisionLimits,
	) {
		this.revisions = new MemoryRevisions(store.database, limits);
	}

	/** 观察的分区：全局层固定值；项目层按工作目录（日常空间的观察照旧按它的目录分区）。 */
	projectIdFor(layer: MemoryLayer, cwd: string | null): string {
		if (layer === "global") return GLOBAL_PROJECT_ID;
		if (!cwd) throw new Error(`${MEMORY_ERROR_CODES.projectLayerUnavailable}: no project is open.`);
		return canonicalProjectId(cwd);
	}

	/** 一层的观察（记忆页列表）；文件型条目归 pi-core。 */
	observations(layer: MemoryLayer, cwd: string | null, limit = 200): MemoryHit[] {
		return this.store.list(this.projectIdFor(layer, cwd), limit);
	}

	/** 用户自己记一条观察（记忆页）。 */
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
