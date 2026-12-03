import { type MemoryClaim, USER_AUTHOR } from "./author";
import type { MemoryStore } from "./store";

export interface ProjectMemoryEntry {
	name: string;
	description: string;
	type: "project";
	body: string;
	/** 原观察的作者与类型（T661：提升后照旧说得清是谁记的、事实还是判断；早期记录不填）。 */
	author?: string;
	claim?: MemoryClaim;
}

/** Host-owned project-memory writer. The compatibility implementation is supplied by the composition root. */
export type ProjectMemoryWriter = (cwd: string, entry: ProjectMemoryEntry) => string;

/**
 * 观察 → 项目记忆（唯一流向）：写入 `<cwd>/.pi/memory/`（人可审阅、可进 git），
 * 再从观察记忆删除，避免两层重复注入。返回写入的文件名；观察不存在时抛错。
 */
export function promoteObservation(
	store: MemoryStore,
	cwd: string,
	projectId: string,
	id: number,
	writeProjectMemory: ProjectMemoryWriter,
	removeObservation: (projectId: string, id: number) => unknown = (pid, oid) =>
		store.remove(pid, oid, USER_AUTHOR),
): string {
	const hit = store.find(projectId, id);
	if (!hit) throw new Error(`memory ${id} not found in this project`);
	const day = new Date(hit.createdAt).toISOString().slice(0, 10);
	const file = writeProjectMemory(cwd, {
		name: `${hit.title.slice(0, 48)} m${hit.id}`,
		description: hit.title,
		type: "project",
		body: [hit.title, hit.body, `（由观察记忆提升：${day} ${hit.kind}）`].filter(Boolean).join("\n\n"),
		...(hit.author ? { author: hit.author } : {}),
		...(hit.claim ? { claim: hit.claim } : {}),
	});
	removeObservation(projectId, id);
	return file;
}
