import { type MemoryClaim, USER_AUTHOR } from "./author";
import type { MemoryStore } from "./store";

export interface ProjectMemoryEntry {
	name: string;
	description: string;
	type: "project";
	body: string;
	/** 原观察的类型（事实还是判断）；提升是用户的操作，作者记为用户。 */
	claim?: MemoryClaim;
}

/** 写文件型条目（组合根接 pi-core 库），返回文件名。 */
export type ProjectMemoryWriter = (entry: ProjectMemoryEntry) => string;

/**
 * 观察 → 文件型记忆（唯一流向）：交给 pi-core 写入（人可审阅、可进 git），
 * 再从观察记忆删除，避免两层重复注入。返回写入的文件名；观察不存在时抛错。
 */
export function promoteObservation(
	store: MemoryStore,
	projectId: string,
	id: number,
	writeProjectMemory: ProjectMemoryWriter,
	removeObservation: (projectId: string, id: number) => unknown = (pid, oid) =>
		store.remove(pid, oid, USER_AUTHOR),
): string {
	const hit = store.find(projectId, id);
	if (!hit) throw new Error(`memory ${id} not found in this project`);
	const day = new Date(hit.createdAt).toISOString().slice(0, 10);
	const file = writeProjectMemory({
		name: `${hit.title.slice(0, 48)} m${hit.id}`,
		description: hit.title,
		type: "project",
		body: [hit.title, hit.body, `（由观察记忆提升：${day} ${hit.kind}）`].filter(Boolean).join("\n\n"),
		...(hit.claim ? { claim: hit.claim } : {}),
	});
	removeObservation(projectId, id);
	return file;
}
