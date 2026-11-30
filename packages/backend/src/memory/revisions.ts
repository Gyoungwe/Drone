import type { DatabaseSync } from "node:sqlite";
import { createLogger } from "../log";
import { parseMemory } from "../project/project-memory";
import { contentHash, type MemoryActor, type MemoryLayer } from "./author";

const log = createLogger("memory");

/**
 * 记忆改动记录（T661）。表结构参考 mem0 的 `memory_history`（Apache-2.0，
 * mem0-ts/src/oss/src/storage/SQLiteManager.ts）；几条撤销规则照 OpenMausBot `server/memory-journal.ts`
 * （Apache-2.0）的设计：改动前内容设上限、超限标「不能撤销」并写原因；记录总量设上限、淘汰最老的；
 * 写记录失败不连累被记录的改动；用内容摘要判断条目在这之后是否又被改过。只借设计，没有复制代码。
 * `node:sqlite` 的变更集不能求逆，所以撤销靠这里存的改动前内容。
 */
export type RevisionAction = "create" | "edit" | "delete" | "undo" | "clear";
export type RevisionEntryKind = "file" | "observation" | "project";

export interface RevisionInput {
	layer: MemoryLayer;
	projectId: string;
	entryKind: RevisionEntryKind;
	/** 文件名，或观察的 id（字符串）。 */
	entryRef: string;
	actor: MemoryActor;
	action: RevisionAction;
	/** 改动前的完整内容（文件原文 / 观察行快照）；null = 改动前不存在。 */
	before: string | null;
	/** 改动后的完整内容；null = 改动后不存在。只存摘要。 */
	after: string | null;
	undoOf?: number;
	/** 「清空」等汇总记录的说明（例如条数）。 */
	summary?: string;
	/** 调用方已知不能撤销时的原因（例如清空）。 */
	notUndoable?: string;
}

export interface RevisionRow {
	id: number;
	layer: MemoryLayer;
	projectId: string;
	entryKind: RevisionEntryKind;
	entryRef: string;
	actor: MemoryActor;
	action: RevisionAction;
	before: string | null;
	beforeHash: string | null;
	afterHash: string | null;
	undoable: boolean;
	reason: string | null;
	summary: string | null;
	undoOf: number | null;
	at: number;
	/** 条目标题快照；T669 之前的记录与「清空」为 null。 */
	title: string | null;
}

export interface RevisionLimits {
	/** 改动前内容上限（字节）；超过就不存原文、标为不能撤销。 */
	maxBeforeBytes: number;
	/** 全部记录里改动前内容的总量上限（字节）。 */
	maxTotalBytes: number;
	/** 记录条数上限。 */
	maxRows: number;
}

export const DEFAULT_REVISION_LIMITS: RevisionLimits = {
	maxBeforeBytes: 512 * 1024,
	maxTotalBytes: 32 * 1024 * 1024,
	maxRows: 5000,
};

export const BEFORE_TOO_LARGE = "before-too-large";
export const CLEAR_NOT_UNDOABLE = "clear-not-undoable";

const hashOf = (text: string | null) => (text === null ? null : contentHash(text));

export class MemoryRevisions {
	constructor(
		private readonly db: DatabaseSync,
		readonly limits: RevisionLimits = DEFAULT_REVISION_LIMITS,
	) {
		db.exec(`
			CREATE TABLE IF NOT EXISTS mem_revisions (
				id INTEGER PRIMARY KEY,
				layer TEXT NOT NULL,
				project_id TEXT NOT NULL,
				entry_kind TEXT NOT NULL,
				entry_ref TEXT NOT NULL,
				actor TEXT,
				action TEXT NOT NULL,
				before TEXT,
				before_hash TEXT,
				after_hash TEXT,
				size INTEGER NOT NULL DEFAULT 0,
				undoable INTEGER NOT NULL,
				reason TEXT,
				summary TEXT,
				undo_of INTEGER,
				at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS mem_revisions_scope ON mem_revisions (project_id, id);
		`);
		// T669：标题快照列，只加列、不写旧行（旧记录读出来是 null）。
		const columns = db.prepare("PRAGMA table_info(mem_revisions)").all() as Array<{ name: string }>;
		if (!columns.some((column) => column.name === "title"))
			db.exec("ALTER TABLE mem_revisions ADD COLUMN title TEXT");
	}

	/**
	 * 记一条改动；失败只记日志并返回 undefined（被记录的那次改动照常成功）。
	 * 改动前内容超过上限时不存原文，这条标为不能撤销并写明原因。
	 */
	record(input: RevisionInput, now = Date.now()): number | undefined {
		try {
			return this.insertRow(input, now);
		} catch (error) {
			log.warn("memory revision not recorded", { error: String(error), action: input.action });
			return undefined;
		}
	}

	/** 写一行并按上限淘汰最老的（record 的内部步骤；单独暴露给故障注入测试）。 */
	insertRow(input: RevisionInput, now: number): number {
		const size = input.before === null ? 0 : Buffer.byteLength(input.before, "utf8");
		const tooLarge = size > this.limits.maxBeforeBytes;
		const reason = input.notUndoable ?? (tooLarge ? BEFORE_TOO_LARGE : null);
		const result = this.db
			.prepare(
				"INSERT INTO mem_revisions (layer, project_id, entry_kind, entry_ref, actor, action, before, before_hash, after_hash, size, undoable, reason, summary, undo_of, at, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				input.layer,
				input.projectId,
				input.entryKind,
				input.entryRef,
				input.actor,
				input.action,
				tooLarge ? null : input.before,
				hashOf(input.before),
				hashOf(input.after),
				tooLarge ? 0 : size,
				reason ? 0 : 1,
				reason,
				input.summary ?? null,
				input.undoOf ?? null,
				now,
				// T669: title snapshot from the content after the change, or before it for a delete.
				titleSnapshot(input.entryKind, input.after ?? input.before),
			);
		this.evict();
		return Number(result.lastInsertRowid);
	}

	/** 超过条数或总量上限时从最老的开始淘汰。 */
	private evict(): void {
		const stats = () =>
			this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM mem_revisions").get() as {
				n: number;
				bytes: number;
			};
		let { n, bytes } = stats();
		while (n > this.limits.maxRows || bytes > this.limits.maxTotalBytes) {
			const oldest = this.db.prepare("SELECT id, size FROM mem_revisions ORDER BY id LIMIT 1").get() as
				| { id: number; size: number }
				| undefined;
			if (!oldest) return;
			this.db.prepare("DELETE FROM mem_revisions WHERE id = ?").run(oldest.id);
			n -= 1;
			bytes -= Number(oldest.size);
		}
	}

	/** 一个分区里被用户改过的条目（`<entryKind>:<entryRef>`），记忆页的「被用户改过」标记用。 */
	userEdited(projectId: string): Set<string> {
		const rows = this.db
			.prepare(
				"SELECT DISTINCT entry_kind, entry_ref FROM mem_revisions WHERE project_id = ? AND actor = 'user' AND action = 'edit'",
			)
			.all(projectId) as Array<{ entry_kind: string; entry_ref: string }>;
		return new Set(rows.map((row) => `${row.entry_kind}:${row.entry_ref}`));
	}

	/** 一个分区里文件型条目的时间（T669）：最近一次新建、最近一次改动（删除不算）。 */
	fileTimes(projectId: string): Map<string, { createdAt?: number; updatedAt?: number }> {
		const rows = this.db
			.prepare(
				"SELECT entry_ref, action, at FROM mem_revisions WHERE project_id = ? AND entry_kind = 'file' AND action != 'delete' ORDER BY id",
			)
			.all(projectId) as Array<{ entry_ref: string; action: RevisionAction; at: number }>;
		const times = new Map<string, { createdAt?: number; updatedAt?: number }>();
		for (const row of rows) {
			const at = Number(row.at);
			const current = times.get(row.entry_ref) ?? {};
			times.set(row.entry_ref, {
				...current,
				...(row.action === "create" ? { createdAt: at } : {}),
				updatedAt: at,
			});
		}
		return times;
	}

	get(id: number): RevisionRow | undefined {
		const row = this.db.prepare(`${SELECT} WHERE id = ?`).get(id) as RawRow | undefined;
		return row ? fromRaw(row) : undefined;
	}

	/** 一个范围（某项目 + 全局层）的改动记录，新的在前。 */
	page(
		projectIds: readonly string[],
		offset: number,
		limit: number,
	): { total: number; items: RevisionRow[] } {
		if (!projectIds.length) return { total: 0, items: [] };
		const marks = projectIds.map(() => "?").join(", ");
		const total = this.db
			.prepare(`SELECT COUNT(*) AS n FROM mem_revisions WHERE project_id IN (${marks})`)
			.get(...projectIds) as { n: number };
		const rows = this.db
			.prepare(`${SELECT} WHERE project_id IN (${marks}) ORDER BY id DESC LIMIT ? OFFSET ?`)
			.all(...projectIds, limit, offset) as unknown as RawRow[];
		return { total: Number(total.n), items: rows.map(fromRaw) };
	}
}

const SELECT =
	"SELECT id, layer, project_id, entry_kind, entry_ref, actor, action, before, before_hash, after_hash, undoable, reason, summary, undo_of, at, title FROM mem_revisions";

type RawRow = {
	id: number;
	layer: MemoryLayer;
	project_id: string;
	entry_kind: RevisionEntryKind;
	entry_ref: string;
	actor: string | null;
	action: RevisionAction;
	before: string | null;
	before_hash: string | null;
	after_hash: string | null;
	undoable: number;
	reason: string | null;
	summary: string | null;
	undo_of: number | null;
	at: number;
	title: string | null;
};

function fromRaw(row: RawRow): RevisionRow {
	return {
		id: Number(row.id),
		layer: row.layer,
		projectId: row.project_id,
		entryKind: row.entry_kind,
		entryRef: row.entry_ref,
		actor: row.actor,
		action: row.action,
		before: row.before,
		beforeHash: row.before_hash,
		afterHash: row.after_hash,
		undoable: row.undoable === 1,
		reason: row.reason,
		summary: row.summary,
		undoOf: row.undo_of === null ? null : Number(row.undo_of),
		at: Number(row.at),
		title: row.title ?? null,
	};
}

/** 从文件原文或观察行快照里取标题；取不到为 null。 */
function titleSnapshot(entryKind: RevisionEntryKind, text: string | null): string | null {
	if (text === null || entryKind === "project") return null;
	if (entryKind === "file") return parseMemory(text)?.name ?? null;
	// Observation snapshots are this module's own JSON (integrity.ts snapshotObservation).
	const title = (JSON.parse(text) as { title?: unknown }).title;
	return typeof title === "string" ? title : null;
}
