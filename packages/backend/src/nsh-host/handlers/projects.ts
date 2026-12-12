import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { dailyWorkspaceDir } from "../../memory/placement";
import { createProjectRoster } from "../../project/project-roster";
import { createProjectSpaceService, protectedRootReason } from "../../project/project-space";
import { StorageRegistry } from "../../storage/registry";
import { privateState } from "../state";
import { type NshHostContext, NshHostError, type ProjectSpace, type RpcHandler } from "../types";
import { assertPathWithinRoots } from "./workspace";

function projectSources(ctx: NshHostContext) {
	const sessions = ctx.backend.sessions;
	const metadata = privateState<ProjectSpace[]>(ctx, "projects", () => []);
	const roster = createProjectRoster({
		agentDir: ctx.agentDir,
		listSessionCwds: async () => ((await sessions?.listAllSessions()) ?? []).map((m) => m.cwd),
	});
	const trusted = (cwd: string) => ctx.backend.projectTrust?.read(cwd).trusted ?? false;
	const space =
		ctx.projectSpace ??
		createProjectSpaceService({
			isTrusted: trusted,
			isRegistered: roster.isRegistered,
			listHostIds: async () => ((await ctx.backend.computeAdapter?.listHosts()) ?? []).map((h) => h.id),
			storage: sessions?.getStorageRegistry?.() ?? new StorageRegistry(),
		});
	async function list(): Promise<ProjectSpace[]> {
		const [saved, state, metas] = await Promise.all([
			metadata.read(),
			roster.list(),
			sessions?.listAllSessions() ?? [],
		]);
		return Promise.all(
			state.projects.map(async (cwd) => {
				const row = saved.find((p) => p.cwd === cwd);
				return {
					id: row?.id ?? cwd,
					cwd,
					name: row?.name ?? basename(cwd),
					trusted: trusted(cwd),
					archived: row?.archived,
					goals: row?.goals ?? [],
					background: (await space.get(cwd)).description,
					sessionCount: metas.filter((m) => m.cwd === cwd).length,
				};
			}),
		);
	}
	return { trusted, roster, metadata, space, list };
}
export function createProjectOps(ctx: NshHostContext): Record<string, RpcHandler> {
	const { trusted, roster, metadata, space, list } = projectSources(ctx);
	async function save(raw: unknown, existing?: ProjectSpace) {
		const input = raw as Partial<ProjectSpace>;
		const name = (input.name ?? existing?.name)?.trim();
		if (!name) throw new NshHostError("INVALID_ARGS", "Missing project name");
		const cwd = await assertPathWithinRoots(input.cwd ?? existing?.cwd ?? "", ctx.workspaceRoots);
		if (protectedRootReason(cwd, realpathSync(homedir()), dailyWorkspaceDir()))
			throw new NshHostError("INVALID_PATH", "Protected project root");
		const duplicate = (await list()).find((p) => p.cwd === cwd && p.id !== existing?.id);
		if (duplicate) throw new NshHostError("CONFLICT", "Project already registered");
		if (input.background !== undefined && !trusted(cwd))
			throw new NshHostError("UNTRUSTED", "Project is not trusted");
		const row: ProjectSpace = {
			name,
			cwd,
			id: existing?.id ?? randomUUID(),
			goals: input.goals ?? existing?.goals,
			archived: input.archived ?? existing?.archived,
			trusted: trusted(cwd),
			sessionCount: existing?.sessionCount ?? 0,
		};
		await roster.add(cwd);
		if (input.background !== undefined) await space.set(cwd, { description: input.background });
		await metadata.update((rows) => [...rows.filter((r) => r.id !== row.id), row]);
		if (existing && existing.cwd !== cwd) await roster.remove(existing.cwd);
		return find(row.id);
	}
	async function find(id: unknown) {
		const row = (await list()).find((p) => p.id === id);
		if (!row) throw new NshHostError("NOT_FOUND", "Unknown project");
		return row;
	}
	return {
		"ops.listProjects": list,
		"ops.createProject": (raw) => save(raw),
		"ops.updateProject": async (id, patch) => save(patch, await find(id)),
		"ops.archiveProject": async (id) => {
			await save({ archived: true }, await find(id));
		},
	};
}
