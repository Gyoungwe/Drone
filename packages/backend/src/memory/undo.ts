import { MEMORY_ERROR_CODES } from "@drone/shared";
import { readMemoryFile, restoreMemoryFile } from "../project/project-memory";
import { canonicalProjectId } from "../project-id";
import { contentHash, GLOBAL_PROJECT_ID, type MemoryActor, USER_AUTHOR } from "./author";
import { restoreObservation, snapshotObservation } from "./integrity";
import type { MemoryLedger } from "./ledger";
import { CLEAR_NOT_UNDOABLE, type RevisionRow } from "./revisions";

/** 一个工作目录能看到的改动记录范围：全局层，加上本项目（有项目时）。 */
function scopesFor(cwd: string | null): string[] {
	return [GLOBAL_PROJECT_ID, ...(cwd ? [canonicalProjectId(cwd)] : [])];
}

/** 改动记录分页：本项目与全局层，新的在前。 */
export function revisionPage(
	ledger: MemoryLedger,
	cwd: string | null,
	offset = 0,
	limit = 50,
): { total: number; items: RevisionRow[] } {
	return ledger.revisions.page(scopesFor(cwd), Math.max(0, offset), Math.min(Math.max(1, limit), 200));
}

function currentState(ledger: MemoryLedger, revision: RevisionRow, cwd: string | null): string | null {
	if (revision.entryKind === "file")
		return readMemoryFile(ledger.dirFor(revision.layer, cwd), revision.entryRef) ?? null;
	return snapshotObservation(ledger.store.database, Number(revision.entryRef));
}

function applyState(ledger: MemoryLedger, revision: RevisionRow, cwd: string | null, state: string | null) {
	if (revision.entryKind === "file") {
		const dir = ledger.dirFor(revision.layer, cwd);
		restoreMemoryFile(dir, revision.entryRef, state);
		ledger.digests.remember(ledger.rootOf(dir), revision.entryRef, state);
		return;
	}
	restoreObservation(ledger.store.database, Number(revision.entryRef), state);
}

/**
 * 撤销一条改动（只给用户）：把改动前内容放回去，撤销本身也记一条。不能撤销的（超限、清空）
 * 以及之后又被改过的（当前内容摘要与这条改动之后的不符）一律拒绝并说明原因。
 */
export function undoRevision(
	ledger: MemoryLedger,
	actor: MemoryActor,
	cwd: string | null,
	revisionId: number,
): { revisionId?: number } {
	if (actor !== USER_AUTHOR)
		throw new Error(`${MEMORY_ERROR_CODES.undoUserOnly}: only the user can undo memory changes.`);
	const revision = ledger.revisions.get(revisionId);
	if (!revision || !scopesFor(cwd).includes(revision.projectId))
		throw new Error(`${MEMORY_ERROR_CODES.revisionNotFound}: ${revisionId}`);
	if (!revision.undoable)
		throw new Error(`${MEMORY_ERROR_CODES.notUndoable}: ${revision.reason ?? "unknown"}`);
	const current = currentState(ledger, revision, cwd);
	if ((current === null ? null : contentHash(current)) !== revision.afterHash)
		throw new Error(
			`${MEMORY_ERROR_CODES.changedSince}: the entry changed after this revision; undo the later change first.`,
		);
	applyState(ledger, revision, cwd, revision.before);
	const id = ledger.revisions.record({
		...ledger.scope(revision.layer, cwd, revision.entryKind, revision.entryRef),
		actor,
		action: "undo",
		before: current,
		after: revision.before,
		undoOf: revision.id,
	});
	return id ? { revisionId: id } : {};
}

/** 「清空」的汇总记录：不存整批快照，只记谁、何时、清了多少条；不可撤销。 */
export function recordClear(
	ledger: MemoryLedger,
	actor: MemoryActor,
	projectId: string,
	cleared: number,
): number | undefined {
	return ledger.revisions.record({
		layer: "project",
		projectId,
		entryKind: "project",
		entryRef: projectId,
		actor,
		action: "clear",
		before: null,
		after: null,
		summary: JSON.stringify({ cleared }),
		notUndoable: CLEAR_NOT_UNDOABLE,
	});
}

/** 清空本项目的观察记忆（只给用户，不可撤销）：必须显式带 confirm: true（二次确认是界面的事）。 */
export function clearProjectMemory(
	ledger: MemoryLedger,
	actor: MemoryActor,
	cwd: string,
	confirm: unknown,
): { cleared: number; revisionId?: number } {
	if (actor !== USER_AUTHOR)
		throw new Error(`${MEMORY_ERROR_CODES.clearUserOnly}: only the user can clear memory.`);
	if (confirm !== true)
		throw new Error(`${MEMORY_ERROR_CODES.clearNeedsConfirm}: pass confirm: true to clear.`);
	const projectId = ledger.projectIdFor("project", cwd);
	const cleared = ledger.store.status(projectId).count;
	ledger.store.clear(projectId);
	const revisionId = recordClear(ledger, actor, projectId, cleared);
	return { cleared, ...(revisionId ? { revisionId } : {}) };
}
