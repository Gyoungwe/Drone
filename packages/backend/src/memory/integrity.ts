import type { DatabaseSync } from "node:sqlite";
import type { MemoryClaim } from "./author";
import { observationHash, searchGrams } from "./store";

/** 观察行的完整快照（撤销时原样放回，id 不变，所以内容摘要与删除前一致）。 */
interface ObservationSnapshot {
	id: number;
	project_id: string;
	session_id: string;
	source_key: string;
	kind: string;
	title: string;
	body: string;
	created_at: number;
	promoted_to: string | null;
	author: string | null;
	claim: string | null;
	layer: string | null;
	content_hash: string | null;
}

const SNAPSHOT_COLUMNS =
	"id, project_id, session_id, source_key, kind, title, body, created_at, promoted_to, author, claim, layer, content_hash";

export function snapshotObservation(db: DatabaseSync, id: number): string | null {
	const row = db.prepare(`SELECT ${SNAPSHOT_COLUMNS} FROM mem_observations WHERE id = ?`).get(id) as
		| ObservationSnapshot
		| undefined;
	if (!row) return null;
	const snapshot: ObservationSnapshot = { ...row, id: Number(row.id), created_at: Number(row.created_at) };
	return JSON.stringify(snapshot);
}

function deleteObservationRow(db: DatabaseSync, id: number): void {
	db.prepare("DELETE FROM mem_observations WHERE id = ?").run(id);
	db.prepare("DELETE FROM mem_fts WHERE rowid = ?").run(id);
}

/** 把观察行恢复成快照（null = 删掉这一行）。 */
export function restoreObservation(db: DatabaseSync, id: number, snapshot: string | null): void {
	db.exec("BEGIN");
	try {
		deleteObservationRow(db, id);
		if (snapshot !== null) {
			const row = JSON.parse(snapshot) as ObservationSnapshot;
			const values = SNAPSHOT_COLUMNS.split(", ").map((column) => row[column as keyof ObservationSnapshot]);
			db.prepare(
				`INSERT INTO mem_observations (${SNAPSHOT_COLUMNS}) VALUES (${values.map(() => "?").join(", ")})`,
			).run(...values);
			db.prepare("INSERT INTO mem_fts (rowid, grams) VALUES (?, ?)").run(
				id,
				searchGrams(`${row.title} ${row.body}`).join(" "),
			);
		}
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

/** 用户编辑一条观察：改标题、正文或类型，重算内容摘要与检索词（作者不变）。 */
export function editObservation(
	db: DatabaseSync,
	id: number,
	patch: { title?: string; body?: string; claim?: MemoryClaim | null },
): void {
	const current = snapshotObservation(db, id);
	if (current === null) throw new Error(`memory m:${id} not found`);
	const row = JSON.parse(current) as ObservationSnapshot;
	const next: ObservationSnapshot = {
		...row,
		title: patch.title ?? row.title,
		body: patch.body ?? row.body,
		claim: patch.claim === undefined ? row.claim : patch.claim,
	};
	next.content_hash = observationHash({
		author: next.author,
		claim: next.claim as MemoryClaim | null,
		kind: next.kind,
		title: next.title,
		body: next.body,
	});
	restoreObservation(db, id, JSON.stringify(next));
}
