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
import { pick, requireDirectory, windowsPicker } from "./conversation-files";
import { publicPath, resolveCanonicalPath, workspacePath } from "./workspace";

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

function checkProtectedRoot(root: string) {
	const home = realpathSync.native(homedir());
	if (protectedRootReason(root, home, dailyWorkspaceDir(home)))
		throw new NshHostError("INVALID_PATH", "Protected project root");
}

export function createProjectOps(ctx: NshHostContext, choose = pick): Record<string, RpcHandler> {
	const { trusted, roster, metadata, space, list } = projectSources(ctx);
	let selected: string | undefined;
	async function checkFolder(path: string) {
		const root = await publicPath(ctx, await resolveCanonicalPath(path), true);
		checkProtectedRoot(root);
		return requireDirectory({ ...ctx, workspaceRoots: new Set([root]) }, root);
	}
	async function save(raw: unknown, existing?: ProjectSpace) {
		const input = raw as Partial<ProjectSpace>;
		const name = (input.name ?? existing?.name)?.trim();
		if (!name) throw new NshHostError("INVALID_ARGS", "Missing project name");
		const requested = input.cwd ?? existing?.cwd ?? "";
		const picked = selected === requested;
		const cwd = picked ? await checkFolder(requested) : await workspacePath(ctx, requested);
		if (picked && cwd !== requested) throw new NshHostError("INVALID_PATH", "Folder changed");
		checkProtectedRoot(cwd);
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
		const saved = await find(row.id);
		if (picked) {
			ctx.workspaceRoots.add(cwd);
			if (selected === cwd) selected = undefined;
		}
		return saved;
	}
	async function find(id: unknown) {
		const row = (await list()).find((p) => p.id === id);
		if (!row) throw new NshHostError("NOT_FOUND", "Unknown project");
		return row;
	}
	return {
		"workspace.pickProjectFolder": async () => {
			const path = await choose(true, ctx.defaultCwd, true);
			if (!path) return null;
			selected = await checkFolder(path);
			return selected;
		},
		"workspace.pickLiterature": (folder) => windowsPicker(folder === true, true),
		"ops.listProjects": list,
		"ops.createProject": (raw) => save(raw),
		"ops.updateProject": async (id, patch) => save(patch, await find(id)),
		"ops.archiveProject": async (id) => {
			await save({ archived: true }, await find(id));
		},
	};
}
