import type { MemoryListItem, MemoryProjectStatus } from "@drone/shared";
import type { PiCoreSource } from "../extensions/pi-core-library";
import { USER_AUTHOR } from "../memory/author";
import { memoryLedger } from "../memory/ledger";
import { projectLayerAvailable } from "../memory/placement";
import { promoteObservation } from "../memory/promote";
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
	promote(cwd: string, id: number): Promise<MemoryProjectStatus>;
	clearProject(cwd: string, options: { confirm: true }): { cleared: number; revisionId?: number };
	migrateProject(sourceCwd: string, targetCwd: string): number;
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
 * 观察记忆的宿主端口：按项目目录读状态、开关、清空、列表、删除、提升（六个方法的行为与原来相同；
 * T661 起这些改动以用户身份记进改动记录），加上记忆页用的用户操作（见 memory-user-port）。
 */
export function createMemoryServicePort(memory: MemoryStore, piCore: PiCoreSource): MemoryServicePort {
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
		promote: async (cwd, id) => {
			// 文件型条目归 pi-core（作者记为用户）；日常空间约定不放 .pi：没有项目层时提升到全局层。
			const location = projectLayerAvailable(cwd)
				? { layer: "project" as const, projectPath: cwd }
				: { layer: "global" as const };
			const lib = await piCore.lib();
			promoteObservation(
				memory,
				canonicalProjectId(cwd),
				id,
				(entry) => lib.saveMemoryAsUser(location, entry).file,
				(_projectId, oid) => ledger.removeObservation(USER_AUTHOR, "project", cwd, oid),
			);
			return status(cwd);
		},
		migrateProject: (sourceCwd, targetCwd) =>
			memory.migrateProjectId(canonicalProjectId(sourceCwd), canonicalProjectId(targetCwd)),
	};
}
