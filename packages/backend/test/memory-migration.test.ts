import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { memoryLedger } from "../src/memory/ledger";
import { MemoryStore } from "../src/memory/store";
import { memoryIndexPrompt } from "../src/project/project-memory";
import { canonicalProjectId } from "../src/project-id";
import { createMemoryUserPort } from "../src/services/memory-user-port";

// T661 acceptance 1: the migration only adds columns. Old rows and old .pi/memory files read back as
// early records (no author, no type), nothing is rewritten, re-running is a no-op, and the base code
// path (its exact SQL, copied from 242cff23 store.ts) still works on the migrated database.

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const BASE_SCHEMA = `
	PRAGMA journal_mode = WAL;
	CREATE TABLE IF NOT EXISTS mem_observations (
		id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL, source_key TEXT NOT NULL,
		kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
		UNIQUE (project_id, session_id, source_key)
	);
	CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(grams, tokenize = 'unicode61');
	CREATE TABLE IF NOT EXISTS mem_settings (project_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);
	ALTER TABLE mem_observations ADD COLUMN promoted_to TEXT;
`;
const BASE_INSERT =
	"INSERT OR IGNORE INTO mem_observations (project_id, session_id, source_key, kind, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
const BASE_LIST =
	"SELECT id, session_id AS sessionId, kind, title, body, created_at AS createdAt, promoted_to AS promotedTo FROM mem_observations WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?";
const BASE_SEARCH =
	"SELECT o.id, o.kind, o.title, o.body, o.created_at AS createdAt FROM mem_observations o WHERE o.project_id = ? AND o.session_id != ? AND o.promoted_to IS NULL ORDER BY o.created_at DESC, o.id DESC LIMIT ?";

const OLD_FILE = "---\nname: 引用格式\ndescription: GB/T 7714\ntype: feedback\n---\n\n参考文献用 GB/T 7714\n";
const OLD_FILE_2 = "---\nname: Lab cluster\ndescription: SLURM\ntype: reference\n---\n\nssh hpc01\n";
const OLD_INDEX =
	"# Memory index\n\n- [引用格式](feedback_引用格式.md) — feedback: GB/T 7714\n- [Lab cluster](reference_lab-cluster.md) — reference: SLURM\n";

function oldWorld() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-mem-migrate-")));
	roots.push(root);
	const dbPath = join(root, "agent", "memory", "memory.db");
	mkdirSync(join(root, "agent", "memory"), { recursive: true });
	const db = new DatabaseSync(dbPath);
	db.exec(BASE_SCHEMA);
	const project = join(root, "project");
	for (let i = 1; i <= 3; i++) {
		const result = db
			.prepare(BASE_INSERT)
			.run(canonicalProjectId(project), `s${i}`, `k${i}`, "command", `cmd ${i}`, `out ${i}`, 1000 + i);
		db.prepare("INSERT INTO mem_fts (rowid, grams) VALUES (?, ?)").run(result.lastInsertRowid, `cmd ${i}`);
	}
	db.close();
	const dir = join(project, ".pi", "memory");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "feedback_引用格式.md"), OLD_FILE);
	writeFileSync(join(dir, "reference_lab-cluster.md"), OLD_FILE_2);
	writeFileSync(join(dir, "MEMORY.md"), OLD_INDEX);
	return { dbPath, project, dir };
}

const digestDir = (dir: string) =>
	readdirSync(dir)
		.sort()
		.map(
			(file) =>
				`${file}:${createHash("sha256")
					.update(readFileSync(join(dir, file)))
					.digest("hex")}`,
		);

it("adds columns only: same counts, early records, files byte-for-byte unchanged, idempotent", () => {
	const { dbPath, project, dir } = oldWorld();
	const filesBefore = digestDir(dir);
	const store = new MemoryStore(dbPath);
	const port = createMemoryUserPort(memoryLedger(store));
	expect(store.status(canonicalProjectId(project)).count).toBe(3);
	const listed = store.list(canonicalProjectId(project));
	expect(listed).toHaveLength(3);
	for (const hit of listed) {
		expect(hit.author).toBeNull();
		expect(hit.claim).toBeNull();
		expect(hit.layer).toBe("project");
		expect(hit.externallyModified).toBe(false);
	}
	const entries = port.entries(project);
	expect(entries.project).toHaveLength(5);
	for (const entry of entries.project ?? []) {
		expect(entry).toMatchObject({ author: null, authorKind: "legacy", claim: null, legacy: true });
		expect(entry.reviewAs).toBe("judgment");
		expect(entry.externallyModified).toBe(false);
	}
	expect(memoryIndexPrompt(project)[0]).toContain("引用格式");
	expect(digestDir(dir)).toEqual(filesBefore);
	const raw = store.database;
	const nulls = raw
		.prepare(
			"SELECT COUNT(*) AS n FROM mem_observations WHERE author IS NULL AND claim IS NULL AND layer IS NULL AND content_hash IS NULL",
		)
		.get() as { n: number };
	expect(Number(nulls.n)).toBe(3);
	const columns = () =>
		(raw.prepare("PRAGMA table_info(mem_observations)").all() as Array<{ name: string }>).map((c) => c.name);
	const once = columns();
	store.close();
	const again = new MemoryStore(dbPath);
	expect(
		(again.database.prepare("PRAGMA table_info(mem_observations)").all() as Array<{ name: string }>).map(
			(c) => c.name,
		),
	).toEqual(once);
	expect(again.status(canonicalProjectId(project)).count).toBe(3);
	again.close();
	expect(digestDir(dir)).toEqual(filesBefore);
});

it("is reversible: the base SQL still works, and dropping the added columns leaves a base database", () => {
	const { dbPath, project } = oldWorld();
	new MemoryStore(dbPath).close();
	const db = new DatabaseSync(dbPath);
	db.prepare(BASE_INSERT).run(canonicalProjectId(project), "s9", "k9", "error", "old code path", "", 2000);
	expect((db.prepare(BASE_LIST).all(canonicalProjectId(project), 50) as unknown[]).length).toBe(4);
	expect((db.prepare(BASE_SEARCH).all(canonicalProjectId(project), "x", 8) as unknown[]).length).toBe(4);
	for (const column of ["author", "claim", "layer", "content_hash"])
		db.exec(`ALTER TABLE mem_observations DROP COLUMN ${column}`);
	expect((db.prepare(BASE_LIST).all(canonicalProjectId(project), 50) as unknown[]).length).toBe(4);
	db.close();
	const reopened = new MemoryStore(dbPath);
	expect(reopened.list(canonicalProjectId(project)).every((hit) => hit.author === null)).toBe(true);
	reopened.close();
});
