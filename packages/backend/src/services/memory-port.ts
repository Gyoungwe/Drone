import type { MemoryListItem, MemoryProjectStatus } from "@drone/shared";
import type { KnowledgeUiServicePort } from "../knowledge/ui";
import { promoteObservation, promoteToKnowledge } from "../memory/promote";
import type { MemoryStore } from "../memory/store";
import { writeMemory } from "../project/project-memory";
import { canonicalProjectId } from "../project-id";

export interface MemoryServicePort {
	getStatus(cwd: string): MemoryProjectStatus;
	setEnabled(cwd: string, enabled: boolean): MemoryProjectStatus;
	clear(cwd: string): MemoryProjectStatus;
	list(cwd: string): MemoryListItem[];
	remove(cwd: string, id: number): MemoryProjectStatus;
	promote(cwd: string, id: number): MemoryProjectStatus;
	promoteToKnowledge(cwd: string, id: number): Promise<{ path: string }>;
}

/** 观察记忆的宿主端口：按项目目录读状态、开关、清空、列表、删除、提升（从 create-backend 原样移出）。 */
export function createMemoryServicePort(
	memory: MemoryStore,
	knowledge: KnowledgeUiServicePort,
): MemoryServicePort {
	return {
		getStatus: (cwd) => memory.status(canonicalProjectId(cwd)),
		setEnabled: (cwd, enabled) => {
			memory.setEnabled(canonicalProjectId(cwd), enabled);
			return memory.status(canonicalProjectId(cwd));
		},
		clear: (cwd) => {
			memory.clear(canonicalProjectId(cwd));
			return memory.status(canonicalProjectId(cwd));
		},
		list: (cwd) => memory.list(canonicalProjectId(cwd)),
		remove: (cwd, id) => {
			memory.remove(canonicalProjectId(cwd), id);
			return memory.status(canonicalProjectId(cwd));
		},
		promote: (cwd, id) => {
			promoteObservation(memory, cwd, canonicalProjectId(cwd), id, writeMemory);
			return memory.status(canonicalProjectId(cwd));
		},
		promoteToKnowledge: (cwd, id) => promoteToKnowledge(memory, knowledge, cwd, canonicalProjectId(cwd), id),
	};
}
