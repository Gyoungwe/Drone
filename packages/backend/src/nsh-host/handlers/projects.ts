import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
	PROJECT_ITEM_TITLE_MAX,
	PROJECT_ITEMS_MAX,
	type ProjectMeta,
	type ProjectMetaPatch,
	type ProjectSpaceItem,
} from "@drone/shared";
import { dailyWorkspaceDir } from "../../memory/placement";
import { canonical, createProjectRoster } from "../../project/project-roster";
import { createProjectSpaceService, protectedRootReason } from "../../project/project-space";
import { StorageRegistry } from "../../storage/registry";
import { privateState } from "../state";
import {
	type NshHostContext,
	NshHostError,
	type ProjectGoal,
	type ProjectSpace,
	type RpcHandler,
} from "../types";
import { pick, requireDirectory, windowsPicker } from "./conversation-files";
import { publicPath, resolveCanonicalPath, workspacePath } from "./workspace";

const VALID_ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;

function expandTilde(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homedir();
	return trimmed.startsWith("~/") || trimmed.startsWith("~\\") ? join(homedir(), trimmed.slice(2)) : trimmed;
}

function setProjectTrust(ctx: NshHostContext, cwd: string, decision: boolean): void {
	const store = ctx.backend.projectTrust?.store;
	if (!store) return;
	if (typeof store.set === "function") store.set(cwd, decision);
	else if (typeof store.setMany === "function") store.setMany([{ path: cwd, decision }]);
}

function normalizeItemId(rawId: string, index: number, seen: Set<string>): string {
	const base = VALID_ITEM_ID.test(rawId)
		? rawId
		: rawId
				.replaceAll(/[^A-Za-z0-9_-]+/g, "-")
				.replaceAll(/^-+|-+$/g, "")
				.slice(0, 64) || `goal-${index + 1}`;
	let candidate = base;
	let suffix = 2;
	while (seen.has(candidate)) {
		const tail = `-${suffix}`;
		candidate = `${base.slice(0, 64 - tail.length)}${tail}`;
		suffix += 1;
	}
	seen.add(candidate);
	return candidate;
}

function goalsToSpaceItems(
	goals: readonly ProjectGoal[],
	existingItems: readonly ProjectSpaceItem[] = [],
): ProjectSpaceItem[] {
	const existingById = new Map(existingItems.map((item) => [item.id, item]));
	const seen = new Set<string>();
	const now = Date.now();
	const out: ProjectSpaceItem[] = [];
	for (let i = 0; i < goals.length && out.length < PROJECT_ITEMS_MAX; i += 1) {
		const goal = goals[i];
		if (!goal) continue;
		const title = goal.title.trim().slice(0, PROJECT_ITEM_TITLE_MAX);
		if (!title) continue;
		const id = normalizeItemId(goal.id, i, seen);
		const prev = existingById.get(id);
		const status: ProjectSpaceItem["status"] = goal.done
			? "done"
			: prev?.status === "in_progress"
				? "in_progress"
				: "todo";
		const unchanged = prev !== undefined && prev.title === title && (prev.status === "done") === goal.done;
		out.push({
			id,
			title,
			status,
			...(prev?.doneMeans ? { doneMeans: prev.doneMeans } : {}),
			...(prev?.notes ? { notes: prev.notes } : {}),
			updatedAt: unchanged ? prev.updatedAt : now,
		});
	}
	return out;
}

const spaceItemsToGoals = (items: readonly ProjectSpaceItem[]): ProjectGoal[] =>
	items.map((item) => ({ id: item.id, title: item.title, done: item.status === "done" }));

function buildSpacePatch(options: {
	isMigrating: boolean;
	input: Partial<ProjectSpace>;
	existing?: ProjectSpace;
	previousSpace: ProjectMeta;
	targetSpace: ProjectMeta;
}): ProjectMetaPatch {
	const { isMigrating, input, existing, previousSpace, targetSpace } = options;
	const patch: ProjectMetaPatch = isMigrating ? { ...previousSpace } : {};
	if (input.background !== undefined) patch.description = input.background;
	const baseItems = isMigrating ? (previousSpace.items ?? targetSpace.items) : targetSpace.items;
	if (input.goals !== undefined) patch.items = goalsToSpaceItems(input.goals, baseItems);
	else if (isMigrating && !patch.items && existing?.goals?.length)
		patch.items = goalsToSpaceItems(existing.goals, baseItems);
	else if (!isMigrating && !targetSpace.items?.length && existing?.goals?.length && input.trusted === true)
		patch.items = goalsToSpaceItems(existing.goals);
	return patch;
}

function applyProjectTrust(
	ctx: NshHostContext,
	cwd: string,
	trusted: (dir: string) => boolean,
	options: { inputTrusted?: boolean; inputBackground?: string; isMigrating: boolean; wasTrusted: boolean },
): void {
	const { inputTrusted, inputBackground, isMigrating, wasTrusted } = options;
	const effectiveTrusted =
		typeof inputTrusted === "boolean" ? inputTrusted : isMigrating && wasTrusted ? true : trusted(cwd);
	if (inputBackground !== undefined && !effectiveTrusted)
		throw new NshHostError("UNTRUSTED", "Project is not trusted");
	if (typeof inputTrusted === "boolean") setProjectTrust(ctx, cwd, inputTrusted);
	else if (isMigrating && wasTrusted) setProjectTrust(ctx, cwd, true);
	if (inputBackground !== undefined && !trusted(cwd))
		throw new NshHostError("UNTRUSTED", "Project is not trusted");
}

async function migrateSessionsToCwd(ctx: NshHostContext, fromCwd: string, toCwd: string): Promise<void> {
	const sessions = ctx.backend.sessions;
	if (!sessions || typeof sessions.moveSessionToProject !== "function") return;
	const fromKey = canonical(fromCwd);
	const metas = await sessions.listAllSessions();
	for (const meta of metas) {
		if (!meta.sessionFile || !meta.cwd || canonical(meta.cwd) !== fromKey) continue;
		await sessions.moveSessionToProject(meta.sessionId, meta.sessionFile, toCwd);
	}
}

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
		const [saved, state, metas, archivedIds] = await Promise.all([
			metadata.read(),
			roster.list(),
			sessions?.listAllSessions() ?? [],
			sessions?.listArchivedSessionIds?.() ?? [],
		]);
		const archivedSet = new Set(archivedIds);
		return Promise.all(
			state.projects.map(async (cwd) => {
				const row = saved.find((p) => p.cwd === cwd);
				const isTrusted = trusted(cwd);
				const meta = await space.get(cwd);
				const cwdKey = canonical(cwd);
				const goals =
					isTrusted && meta.items !== undefined ? spaceItemsToGoals(meta.items) : (row?.goals ?? []);
				return {
					id: row?.id ?? cwd,
					cwd,
					name: row?.name ?? basename(cwd),
					trusted: isTrusted,
					archived: row?.archived,
					goals,
					background: meta.description,
					sessionCount: metas.filter(
						(m) => canonical(m.cwd) === cwdKey && !m.archived && !archivedSet.has(m.sessionId),
					).length,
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

function assertNoDuplicate(projects: readonly ProjectSpace[], cwd: string, existingId?: string): void {
	const duplicate = projects.find((p) => p.cwd === cwd && p.id !== existingId);
	if (!duplicate) return;
	throw new NshHostError(
		"CONFLICT",
		duplicate.archived
			? "Project is archived; restore it from archived projects"
			: "Project already registered",
	);
}

async function checkFolder(ctx: NshHostContext, path: string, recursive = true) {
	const root = await publicPath(ctx, await resolveCanonicalPath(path), recursive);
	checkProtectedRoot(root);
	return requireDirectory({ ...ctx, workspaceRoots: new Set([root]) }, root);
}

async function resolveProjectCwd(
	ctx: NshHostContext,
	rawRequested: string,
	selected: string | undefined,
	existing?: ProjectSpace,
) {
	const requested = expandTilde(rawRequested);
	const picked = selected !== undefined && (selected === rawRequested || selected === requested);
	const keepingExisting = existing !== undefined && requested === existing.cwd;
	const cwd = picked
		? await checkFolder(ctx, requested, true)
		: keepingExisting
			? await checkFolder(ctx, requested, false)
			: await workspacePath(ctx, requested);
	if (picked && cwd !== requested) throw new NshHostError("INVALID_PATH", "Folder changed");
	checkProtectedRoot(cwd);
	return { cwd, picked };
}

type ProjectSources = ReturnType<typeof projectSources>;

async function persistProject(
	ctx: NshHostContext,
	sources: ProjectSources,
	raw: unknown,
	selected: string | undefined,
	existing?: ProjectSpace,
): Promise<{ saved: ProjectSpace; clearSelected: boolean }> {
	const { trusted, roster, metadata, space, list } = sources;
	const input = raw as Partial<ProjectSpace>;
	const name = (input.name ?? existing?.name)?.trim();
	if (!name) throw new NshHostError("INVALID_ARGS", "Missing project name");
	const { cwd, picked } = await resolveProjectCwd(ctx, input.cwd ?? existing?.cwd ?? "", selected, existing);
	assertNoDuplicate(await list(), cwd, existing?.id);
	const isMigrating = Boolean(existing && existing.cwd !== cwd);
	const wasTrusted = existing ? trusted(existing.cwd) : false;
	const previousSpace = isMigrating && existing && wasTrusted ? await space.get(existing.cwd) : {};
	applyProjectTrust(ctx, cwd, trusted, {
		inputTrusted: input.trusted,
		inputBackground: input.background,
		isMigrating,
		wasTrusted,
	});
	await roster.add(cwd);
	if (trusted(cwd)) {
		const targetSpace = await space.get(cwd);
		const patch = buildSpacePatch({ isMigrating, input, existing, previousSpace, targetSpace });
		if (Object.keys(patch).length > 0) await space.set(cwd, patch);
	}
	if (isMigrating && existing) await migrateSessionsToCwd(ctx, existing.cwd, cwd);
	const row: ProjectSpace = {
		name,
		cwd,
		id: existing?.id ?? randomUUID(),
		goals: input.goals ?? existing?.goals,
		archived: input.archived ?? existing?.archived,
		trusted: trusted(cwd),
		sessionCount: existing?.sessionCount ?? 0,
	};
	await metadata.update((rows) => [...rows.filter((r) => r.id !== row.id), row]);
	if (isMigrating && existing) await roster.remove(existing.cwd);
	if (isMigrating || input.archived === false || picked) ctx.workspaceRoots.add(cwd);
	const saved = (await list()).find((p) => p.id === row.id);
	if (!saved) throw new NshHostError("NOT_FOUND", "Unknown project");
	return { saved, clearSelected: picked && selected === cwd };
}

export function createProjectOps(ctx: NshHostContext, choose = pick): Record<string, RpcHandler> {
	const sources = projectSources(ctx);
	let selected: string | undefined;
	const find = async (id: unknown) => {
		const row = (await sources.list()).find((p) => p.id === id);
		if (!row) throw new NshHostError("NOT_FOUND", "Unknown project");
		return row;
	};
	const save = async (raw: unknown, existing?: ProjectSpace) => {
		const { saved, clearSelected } = await persistProject(ctx, sources, raw, selected, existing);
		if (clearSelected) selected = undefined;
		return saved;
	};
	return {
		"workspace.pickProjectFolder": async () => {
			const path = await choose(true, ctx.defaultCwd, true);
			if (!path) return null;
			selected = await checkFolder(ctx, path, true);
			return selected;
		},
		"workspace.pickLiterature": (folder) => windowsPicker(folder === true, true),
		"ops.listProjects": sources.list,
		"ops.createProject": (raw) => save(raw),
		"ops.updateProject": async (id, patch) => save(patch, await find(id)),
		"ops.archiveProject": async (id) => {
			await save({ archived: true }, await find(id));
		},
	};
}
