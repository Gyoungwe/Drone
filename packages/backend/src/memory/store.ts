import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MemoryProjectStatus } from "@drone/shared";
import {
	assertCanModify,
	contentHash,
	type MemoryActor,
	type MemoryAuthor,
	type MemoryClaim,
	type MemoryLayer,
	SYSTEM_AUTHOR,
} from "./author";

/** 一条自动捕获的观察（首批：只存规则化摘要，不存工具原始输出）。 */
export interface MemoryObservation {
	projectId: string;
	sessionId: string;
	/** 去重键：同一会话里的同一来源（如工具调用 id）只记一次。 */
	sourceKey: string;
	/** note = 用户自己记的（早期也有 bot 写的）。 */
	kind: "prompt" | "change" | "command" | "error" | "summary" | "note";
	title: string;
	body: string;
	/** 缺省 = 系统自动记录（钩子写入）；bot 主动写的由宿主填 `bot:<id>`。 */
	author?: MemoryAuthor;
	claim?: MemoryClaim | null;
	/** 缺省 = 项目层；全局层的 projectId 用 GLOBAL_PROJECT_ID。 */
	layer?: MemoryLayer;
}

export interface MemoryHit {
	id: number;
	/** 已沉淀到知识库的笔记路径；沉淀后不再注入。 */
	promotedTo?: string | null;
	sessionId?: string;
	kind: MemoryObservation["kind"];
	title: string;
	body: string;
	createdAt: number;
	/** null = 早期记录（迁移前写入，不猜作者）。 */
	author?: MemoryAuthor;
	claim?: MemoryClaim | null;
	layer?: MemoryLayer;
	/** 写入时存的内容摘要与现在的内容不符（有人绕过接口改了库）。 */
	externallyModified?: boolean;
}

/** 观察的内容摘要：作者、类型与正文一起算，直接改库里任何一项都能被发现。 */
export function observationHash(row: {
	author?: MemoryAuthor;
	claim?: MemoryClaim | null;
	kind: string;
	title: string;
	body: string;
}): string {
	return contentHash(JSON.stringify([row.author ?? null, row.claim ?? null, row.kind, row.title, row.body]));
}

/** 迁移只加列、不写数据：旧行的作者、类型、层、摘要都留空（读出来即早期记录、项目层）。 */
const ADDED_COLUMNS = ["promoted_to", "author", "claim", "layer", "content_hash"] as const;
const COLUMNS =
	"o.id, o.session_id AS sessionId, o.kind, o.title, o.body, o.created_at AS createdAt, o.promoted_to AS promotedTo, o.author, o.claim, o.layer, o.content_hash AS contentHash";
type Row = MemoryHit & { contentHash?: string | null; layer?: MemoryLayer | null };

/**
 * 行 → 命中：补上层与「被外部改过」，不带出摘要本身。经接口写的行都有摘要：有摘要就比对；
 * 没摘要却有作者、类型或层的不是经接口写的（同文件型的规则），也算被外部改过。三样都没有的是早期记录。
 */
function toHit(row: Row): MemoryHit {
	const { contentHash: hash, ...hit } = row;
	const stamped = row.author != null || row.claim != null || row.layer != null;
	return {
		...hit,
		layer: row.layer ?? "project",
		externallyModified: typeof hash === "string" ? hash !== observationHash(row) : stamped,
	};
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const RUNS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}_]+/gu;

/** 检索词：中日韩连续字符切成二元组，其他按词。FTS5 unicode61 会把整段中文当一个词，直接搜几乎不命中。 */
export function searchGrams(text: string): string[] {
	const out = new Set<string>();
	for (const run of text.toLowerCase().match(RUNS) ?? []) {
		if (!CJK.test(run)) {
			if (run.length > 1) out.add(run);
		} else if (run.length === 1) out.add(run);
		else for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
	}
	return [...out];
}

/** 观察记忆：本机 SQLite，三张表（观察 / FTS / 按项目设置），按 project_id 隔离。 */
export class MemoryStore {
	private readonly db: DatabaseSync;
	private readonly loaded = new Map<string, number>();
	private closed = false;

	constructor(path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.db = new DatabaseSync(path);
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS mem_observations (
				id INTEGER PRIMARY KEY,
				project_id TEXT NOT NULL,
				session_id TEXT NOT NULL,
				source_key TEXT NOT NULL,
				kind TEXT NOT NULL,
				title TEXT NOT NULL,
				body TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				UNIQUE (project_id, session_id, source_key)
			);
			CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(grams, tokenize = 'unicode61');
			CREATE TABLE IF NOT EXISTS mem_settings (project_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
		`);
		const columns = this.db.prepare("PRAGMA table_info(mem_observations)").all() as Array<{ name: string }>;
		const have = new Set(columns.map((column) => column.name));
		for (const column of ADDED_COLUMNS)
			if (!have.has(column)) this.db.exec(`ALTER TABLE mem_observations ADD COLUMN ${column} TEXT`);
	}

	/** 同一个库（改动记录、文件摘要与快照在 memory/ 内部共用；不对外）。 */
	get database(): DatabaseSync {
		return this.db;
	}

	isEnabled(projectId: string): boolean {
		const row = this.db.prepare("SELECT enabled FROM mem_settings WHERE project_id = ?").get(projectId) as
			| { enabled: number }
			| undefined;
		return row ? row.enabled === 1 : true;
	}

	setEnabled(projectId: string, enabled: boolean): void {
		this.db
			.prepare(
				"INSERT INTO mem_settings (project_id, enabled) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET enabled = excluded.enabled",
			)
			.run(projectId, enabled ? 1 : 0);
	}

	/** 写入一条观察；重复来源被唯一约束忽略。返回是否新增。 */
	add(obs: MemoryObservation, now = Date.now()): boolean {
		return this.insert(obs, now) !== undefined;
	}

	/** 写入一条观察并返回 id（重复来源返回 undefined）。作者缺省为系统自动记录。 */
	insert(obs: MemoryObservation, now = Date.now()): number | undefined {
		if (!this.isEnabled(obs.projectId)) return undefined;
		const author = obs.author === undefined ? SYSTEM_AUTHOR : obs.author;
		const claim = obs.claim ?? null;
		const hash = observationHash({ ...obs, author, claim });
		const result = this.db
			.prepare(
				"INSERT OR IGNORE INTO mem_observations (project_id, session_id, source_key, kind, title, body, created_at, author, claim, layer, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				obs.projectId,
				obs.sessionId,
				obs.sourceKey,
				obs.kind,
				obs.title,
				obs.body,
				now,
				author,
				claim,
				obs.layer ?? "project",
				hash,
			);
		if (result.changes === 0) return undefined;
		this.db
			.prepare("INSERT INTO mem_fts (rowid, grams) VALUES (?, ?)")
			.run(result.lastInsertRowid, searchGrams(`${obs.title} ${obs.body}`).join(" "));
		return Number(result.lastInsertRowid);
	}

	/** 会话摘要：每个会话只保留最新一条（每轮结束覆盖）。 */
	upsertSummary(projectId: string, sessionId: string, title: string, body: string, now = Date.now()): void {
		if (!this.isEnabled(projectId)) return;
		this.db.exec("BEGIN");
		try {
			const old = this.db
				.prepare(
					"SELECT id FROM mem_observations WHERE project_id = ? AND session_id = ? AND source_key = 'summary'",
				)
				.get(projectId, sessionId) as { id: number } | undefined;
			if (old) {
				this.db.prepare("DELETE FROM mem_fts WHERE rowid = ?").run(old.id);
				this.db.prepare("DELETE FROM mem_observations WHERE id = ?").run(old.id);
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		this.add({ projectId, sessionId, sourceKey: "summary", kind: "summary", title, body }, now);
	}

	/** 召回本项目观察（排除当前会话自身）：先按相关度，不足 limit 时用最近的观察补齐。 */
	search(
		projectId: string,
		query: string,
		options: {
			excludeSession?: string;
			includeSessionBefore?: number;
			onlySessionBefore?: { sessionId: string; timestamp: number };
			limit?: number;
			projectOnly?: boolean;
		} = {},
	): MemoryHit[] {
		const limit = options.limit ?? 8;
		const select = `SELECT ${COLUMNS} FROM mem_observations o`;
		const scope = options.projectOnly
			? "(o.project_id = ? AND o.layer = 'project')"
			: "(o.project_id = ? OR o.layer = 'global')";
		const sessionScope = options.onlySessionBefore
			? "(o.session_id = ? AND o.created_at < ?)"
			: options.excludeSession
				? options.includeSessionBefore !== undefined
					? "(o.session_id != ? OR o.created_at < ?)"
					: "o.session_id != ?"
				: "1=1";
		const sessionArgs = options.onlySessionBefore
			? [options.onlySessionBefore.sessionId, options.onlySessionBefore.timestamp]
			: options.excludeSession
				? options.includeSessionBefore !== undefined
					? [options.excludeSession, options.includeSessionBefore]
					: [options.excludeSession]
				: [];
		const terms = searchGrams(query).map((g) => `"${g.replaceAll('"', '""')}"`);
		const matched = terms.length
			? (this.db
					.prepare(
						`${select} JOIN mem_fts f ON f.rowid = o.id WHERE mem_fts MATCH ? AND ${scope} AND ${sessionScope} AND o.promoted_to IS NULL ORDER BY bm25(mem_fts), o.created_at DESC LIMIT ?`,
					)
					.all(terms.join(" OR "), projectId, ...sessionArgs, limit) as unknown as Row[])
			: [];
		const recent = this.db
			.prepare(
				`${select} WHERE ${scope} AND ${sessionScope} AND o.promoted_to IS NULL ORDER BY o.created_at DESC, o.id DESC LIMIT ?`,
			)
			.all(projectId, ...sessionArgs, limit) as unknown as Row[];
		const seen = new Set(matched.map((hit) => hit.id));
		return [...matched, ...recent.filter((hit) => !seen.has(hit.id))].slice(0, limit).map(toHit);
	}

	markLoaded(projectId: string, count: number): void {
		this.loaded.set(projectId, count);
	}

	status(projectId: string): MemoryProjectStatus {
		const row = this.db
			.prepare("SELECT COUNT(*) AS n FROM mem_observations WHERE project_id = ?")
			.get(projectId) as {
			n: number;
		};
		return {
			enabled: this.isEnabled(projectId),
			count: Number(row.n),
			lastLoaded: this.loaded.get(projectId) ?? 0,
		};
	}

	/** 本项目（或全局层，projectId = GLOBAL_PROJECT_ID）最近的观察（设置与记忆页列表用）。 */
	list(projectId: string, limit = 50): MemoryHit[] {
		return (
			this.db
				.prepare(
					`SELECT ${COLUMNS} FROM mem_observations o WHERE o.project_id = ? ORDER BY o.created_at DESC, o.id DESC LIMIT ?`,
				)
				.all(projectId, limit) as unknown as Row[]
		).map(toHit);
	}

	/** 取本项目的一条观察；不属于本项目返回 undefined。 */
	find(projectId: string, id: number): MemoryHit | undefined {
		const row = this.db
			.prepare(`SELECT ${COLUMNS} FROM mem_observations o WHERE o.project_id = ? AND o.id = ?`)
			.get(projectId, id) as unknown as Row | undefined;
		return row ? toHit(row) : undefined;
	}

	/** 删除本项目的一条观察（含 FTS 行）：操作者不是作者（用户除外）就拒绝。返回是否删除。 */
	remove(projectId: string, id: number, actor: MemoryActor): boolean {
		const hit = this.find(projectId, id);
		if (!hit) return false;
		assertCanModify(actor, hit.author ?? null, hit.externallyModified === true, `observation m:${id}`);
		this.db.prepare("DELETE FROM mem_observations WHERE project_id = ? AND id = ?").run(projectId, id);
		this.db.prepare("DELETE FROM mem_fts WHERE rowid = ?").run(id);
		return true;
	}

	/** 同一会话改过的文件（沉淀笔记的来源信息）。 */
	sessionFiles(projectId: string, sessionId: string): string[] {
		const rows = this.db
			.prepare(
				"SELECT title FROM mem_observations WHERE project_id = ? AND session_id = ? AND kind = 'change' ORDER BY id LIMIT 50",
			)
			.all(projectId, sessionId) as Array<{ title: string }>;
		return rows.map((row) => row.title.replace(/^修改 /u, ""));
	}

	/** 标记为已沉淀（单向）：之后不再参与召回与注入。 */
	markPromoted(projectId: string, id: number, path: string): boolean {
		return (
			this.db
				.prepare(
					"UPDATE mem_observations SET promoted_to = ? WHERE project_id = ? AND id = ? AND promoted_to IS NULL",
				)
				.run(path, projectId, id).changes > 0
		);
	}

	clear(projectId: string): void {
		this.db.exec("BEGIN");
		try {
			this.db
				.prepare("DELETE FROM mem_fts WHERE rowid IN (SELECT id FROM mem_observations WHERE project_id = ?)")
				.run(projectId);
			this.db.prepare("DELETE FROM mem_observations WHERE project_id = ?").run(projectId);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		this.loaded.delete(projectId);
	}

	/**
	 * 项目目录迁移：在事务中把 mem_observations 与 mem_settings 从旧 projectId 迁至新 projectId。
	 * 遇 UNIQUE(project_id, session_id, source_key) 冲突时用 OR IGNORE 跳过，并回读确认实际迁移行数。
	 */
	migrateProjectId(fromProjectId: string, toProjectId: string): number {
		if (!fromProjectId || !toProjectId || fromProjectId === toProjectId) return 0;
		const countOf = (pid: string): number => {
			const row = this.db
				.prepare("SELECT COUNT(*) AS n FROM mem_observations WHERE project_id = ?")
				.get(pid) as { n: number };
			return Number(row.n);
		};
		let migrated = 0;
		this.db.exec("BEGIN");
		try {
			const beforeTarget = countOf(toProjectId);
			const result = this.db
				.prepare("UPDATE OR IGNORE mem_observations SET project_id = ? WHERE project_id = ?")
				.run(toProjectId, fromProjectId);
			this.db
				.prepare(
					"INSERT OR IGNORE INTO mem_settings (project_id, enabled) SELECT ?, enabled FROM mem_settings WHERE project_id = ?",
				)
				.run(toProjectId, fromProjectId);
			this.db.prepare("DELETE FROM mem_settings WHERE project_id = ?").run(fromProjectId);
			const afterTarget = countOf(toProjectId);
			migrated = afterTarget - beforeTarget;
			if (migrated !== Number(result.changes)) {
				throw new Error(
					`observation migration count mismatch: expected ${String(result.changes)}, got ${migrated}`,
				);
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
		this.loaded.delete(fromProjectId);
		return migrated;
	}

	isClosed(): boolean {
		return this.closed;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}
}
