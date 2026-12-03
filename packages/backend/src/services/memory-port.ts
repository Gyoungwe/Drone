import type { MemoryListItem, MemoryProjectStatus } from "@drone/shared";
import type { PiCoreSource } from "../extensions/pi-core-library";
import type { KnowledgeUiServicePort } from "../knowledge/ui";
import { USER_AUTHOR } from "../memory/author";
import { snapshotObservation } from "../memory/integrity";
import { memoryLedger } from "../memory/ledger";
import { projectLayerAvailable } from "../memory/placement";
import { promoteObservation, promoteToKnowledge } from "../memory/promote";
import type { MemoryStore } from "../memory/store";
import { clearProjectMemory, recordClear } from "../memory/undo";
import { canonicalProjectId } from "../project-id";
import { createMemoryUserPort, type MemoryUserPort } from "./memory-user-port";

export interface MemoryServicePort extends MemoryUserPort {
	getStatus(cwd: string): MemoryProjectStatus;
	setEnabled(cwd: string, enabled: boolean): MemoryProjectStatus;
	clear(cwd: string): MemoryProjectStatus;
	list(cwd: string): MemoryListItem[];
	remove(cwd: string, id: number): MemoryProjectStatus;
	promote(cwd: string, id: number): MemoryProjectStatus;
	promoteToKnowledge(cwd: string, id: number): Promise<{ path: string }>;
	clearProject(cwd: string, options: { confirm: true }): { cleared: number; revisionId?: number };
}

/** 设置列表只带契约里的字段（摘要、内部列不出宿主）。 */
function listItem(hit: ReturnType<MemoryStore["list"]>[number]): MemoryListItem {
	return {
		id: hit.id,
		kind: hit.kind,
		title: hit.title,
		body: hit.body,
		createdAt: hit.createdAt,
		...(hit.sessionId ? { sessionId: hit.sessionId } : {}),
		...(hit.promotedTo !== undefined ? { promotedTo: hit.promotedTo } : {}),
		author: hit.author ?? null,
		claim: hit.claim ?? null,
		layer: hit.layer ?? "project",
		externallyModified: hit.externallyModified === true,
	};
}

/**
 * 观察记忆的宿主端口：按项目目录读状态、开关、清空、列表、删除、提升（七个方法的行为与原来相同；
 * T661 起这些改动以用户身份记进改动记录），加上记忆页用的用户操作（见 memory-user-port）。
 */
export function createMemoryServicePort(
	memory: MemoryStore,
	knowledge: KnowledgeUiServicePort,
	piCore: PiCoreSource,
): MemoryServicePort {
	const ledger = memoryLedger(memory);
	const status = (cwd: string) => memory.status(canonicalProjectId(cwd));
	return {
		...createMemoryUserPort(ledger, piCore),
		getStatus: status,
		setEnabled: (cwd, enabled) => {
			memory.setEnabled(canonicalProjectId(cwd), enabled);
			return status(cwd);
		},
		clear: (cwd) => {
			const projectId = canonicalProjectId(cwd);
			const cleared = memory.status(projectId).count;
			memory.clear(projectId);
			recordClear(ledger, USER_AUTHOR, projectId, cleared);
			return status(cwd);
		},
		clearProject: (cwd, options) => clearProjectMemory(ledger, USER_AUTHOR, cwd, options?.confirm),
		list: (cwd) => memory.list(canonicalProjectId(cwd)).map(listItem),
		remove: (cwd, id) => {
			ledger.removeObservation(USER_AUTHOR, "project", cwd, id);
			return status(cwd);
		},
		promote: (cwd, id) => {
			// 日常空间约定不放 .pi：没有项目层时提升到全局层。
			const layer = projectLayerAvailable(cwd) ? "project" : "global";
			promoteObservation(
				memory,
				cwd,
				canonicalProjectId(cwd),
				id,
				(dir, { author, ...entry }) => ledger.saveFile(USER_AUTHOR, layer, dir, entry, author ?? null).file,
				(_projectId, oid) => ledger.removeObservation(USER_AUTHOR, "project", cwd, oid),
			);
			return status(cwd);
		},
		promoteToKnowledge: async (cwd, id) => {
			const before = snapshotObservation(memory.database, id);
			const saved = await promoteToKnowledge(memory, knowledge, cwd, canonicalProjectId(cwd), id);
			if (before !== snapshotObservation(memory.database, id))
				ledger.recordObservationChange(USER_AUTHOR, cwd, id, before, "edit");
			return saved;
		},
	};
}
