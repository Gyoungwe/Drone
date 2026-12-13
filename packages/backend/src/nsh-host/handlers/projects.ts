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
	const t = rawPath.trim();
	if (t === "~") return homedir();
	return t.startsWith("~/") || t.startsWith("~\\") ? join(homedir(), t.slice(2)) : t;
}

function setProjectTrust(ctx: NshHostContext, cwd: string, decision: boolean): void {
	const store = ctx.backend.projectTrust?.store;
	if (!store) return;
	if (typeof store.set === "function") store.set(cwd, decision);
	else if (typeof store.setMany === "function") store.setMany([{ path: cwd, decision }]);
}

function normalizeItemId(rawId: unknown, index: number, seen: Set<string>): string {
	const idStr = typeof rawId === "string" ? rawId : "";
	const base = VALID_ITEM_ID.test(idStr)
		? idStr
		: idStr
				.replaceAll(/[^A-Za-z0-9_-]+/g, "-")
				.replaceAll(/^-+|-+$/g, "")
				.slice(0, 64) || `goal-${index + 1}`;
	let candidate = base;
	for (let suffix = 2; seen.has(candidate); suffix += 1) {
		const tail = `-${suffix}`;
		candidate = `${base.slice(0, 64 - tail.length)}${tail}`;
	}
	seen.add(candidate);
	return candidate;
}

function sanitizeGoals(goals: readonly ProjectGoal[]): ProjectGoal[] {
	const seen = new Set<string>();
	const out: ProjectGoal[] = [];
	for (let i = 0; i < goals.length && out.length < PROJECT_ITEMS_MAX; i += 1) {
		const goal = goals[i];
		if (!goal || typeof goal.title !== "string") continue;
		const title = goal.title.trim().slice(0, PROJECT_ITEM_TITLE_MAX).trim();
		if (!title) continue;
		out.push({ id: normalizeItemId(goal.id, i, seen), title, done: Boolean(goal.done) });
	}
	return out;
}

function goalsToSpaceItems(
	goals: readonly ProjectGoal[],
	existing: readonly ProjectSpaceItem[] = [],
): ProjectSpaceItem[] {
	const byId = new Map(existing.map((item) => [item.id, item]));
	const now = Date.now();
	return sanitizeGoals(goals).map((goal) => {
		const prev = byId.get(goal.id);
		const status: ProjectSpaceItem["status"] = goal.done
			? "done"
			: prev?.status === "in_progress"
				? "in_progress"
				: "todo";
		const same = prev !== undefined && prev.title === goal.title && (prev.status === "done") === goal.done;
		return {
			id: goal.id,
			title: goal.title,
			status,
			...(prev?.doneMeans ? { doneMeans: prev.doneMeans } : {}),
			...(prev?.notes ? { notes: prev.notes } : {}),
			updatedAt: same ? prev.updatedAt : now,
		};
	});
}

const spaceItemsToGoals = (items: readonly ProjectSpaceItem[]): ProjectGoal[] =>
	items.map((item) => ({ id: item.id, title: item.title, done: item.status === "done" }));

function buildSpacePatch(
	isMigrating: boolean,
	input: Partial<ProjectSpace>,
	existing: ProjectSpace | undefined,
	prevSpace: ProjectMeta,
	targetSpace: ProjectMeta,
): ProjectMetaPatch {
	const patch: ProjectMetaPatch = isMigrating ? { ...prevSpace } : {};
	if (input.background !== undefined) patch.description = input.background;
	const base = isMigrating ? (prevSpace.items ?? targetSpace.items) : targetSpace.items;
	if (input.goals !== undefined) patch.items = goalsToSpaceItems(input.goals, base);
	else if (isMigrating && !patch.items && existing?.goals?.length)
		patch.items = goalsToSpaceItems(existing.goals, base);
	else if (!isMigrating && !targetSpace.items?.length && existing?.goals?.length && input.trusted === true)
		patch.items = goalsToSpaceItems(existing.goals);
	return patch;
}

function applyProjectTrust(
	ctx: NshHostContext,
	cwd: string,
	trusted: (dir: string) => boolean,
	input: Partial<ProjectSpace>,
	isMigrating: boolean,
	existingCwd?: string,
): void {
	const pt = ctx.backend.projectTrust;
	const prev = isMigrating && existingCwd ? pt?.read(existingCwd) : undefined;
	const target = pt?.read(cwd);
	// Never override an explicit target deny or escalate implicit (no-.pi) trust onto protected resources.
	const decision =
		typeof input.trusted === "boolean"
			? input.trusted
			: isMigrating && target?.decision === null && prev?.decision !== null
				? prev?.decision
				: undefined;
	const effective = typeof decision === "boolean" ? decision : trusted(cwd);
	if (input.background !== undefined && !effective)
		throw new NshHostError("UNTRUSTED", "Project is not trusted");
	if (typeof decision === "boolean") setProjectTrust(ctx, cwd, decision);
	if (input.background !== undefined && !trusted(cwd))
		throw new NshHostError("UNTRUSTED", "Project is not trusted");
}

async function assertNoBusySessions(ctx: NshHostContext, fromCwd: string): Promise<void> {
	const sessions = ctx.backend.sessions;
	const busyIds = new Set(
		(sessions?.listActiveSessionRuntime?.() ?? [])
			.filter((r) => r.streaming || r.compacting)
			.map((r) => r.sessionId),
	);
	if (!sessions || busyIds.size === 0) return;
	const fromKey = canonical(fromCwd);
	const metas = await sessions.listAllSessions();
	if (metas.some((m) => m.cwd && canonical(m.cwd) === fromKey && busyIds.has(m.sessionId)))
		throw new NshHostError("SESSION_BUSY", "Cannot migrate project while a session is active");
}

async function migrateSessionsToCwd(ctx: NshHostContext, fromCwd: string, toCwd: string): Promise<void> {
	const sessions = ctx.backend.sessions;
	const fromKey = canonical(fromCwd);
	const toKey = canonical(toCwd);
	if (
		!sessions ||
		typeof sessions.moveSessionToProject !== "function" ||
		!fromKey ||
		!toKey ||
		fromKey === toKey
	)
		return;
	for (const meta of await sessions.listAllSessions()) {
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
				const cwdKey = canonical(cwd);
				const row = saved.find((p) => p.cwd === cwd);
				const isTrusted = trusted(cwd);
				const meta = await space.get(cwd).catch(() => ({}) as ProjectMeta);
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
	const key = canonical(cwd);
	const dup = projects.find((p) => (p.cwd === cwd || canonical(p.cwd) === key) && p.id !== existingId);
	if (!dup) return;
	const msg = dup.archived
		? "Project is archived; restore it from archived projects"
		: "Project already registered";
	throw new NshHostError("CONFLICT", msg);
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
	savedRow?: ProjectSpace,
) {
	const requested = expandTilde(rawRequested);
	const picked = selected !== undefined && (selected === rawRequested || selected === requested);
	const keepingSaved = savedRow !== undefined && requested === savedRow.cwd;
	let cwd: string;
	if (picked) cwd = await checkFolder(ctx, requested, true);
	else if (keepingSaved) cwd = await checkFolder(ctx, requested, false);
	else {
		const safe = await workspacePath(ctx, requested);
		checkProtectedRoot(safe);
		cwd = await requireDirectory(ctx, safe);
	}
	if ((picked || keepingSaved) && cwd !== requested) throw new NshHostError("INVALID_PATH", "Folder changed");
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
	savedRow?: ProjectSpace,
): Promise<{ saved: ProjectSpace; clearSelected: boolean }> {
	const { trusted, roster, metadata, space, list } = sources;
	const input = raw as Partial<ProjectSpace>;
	const name = (input.name ?? existing?.name)?.trim();
	if (!name) throw new NshHostError("INVALID_ARGS", "Missing project name");
	const { cwd, picked } = await resolveProjectCwd(ctx, input.cwd ?? existing?.cwd ?? "", selected, savedRow);
	const current = await list();
	assertNoDuplicate(current, cwd, existing?.id);
	const isMigrating = Boolean(existing && existing.cwd !== cwd);
	if (isMigrating && existing?.archived && input.archived !== false)
		throw new NshHostError("INVALID_STATE", "Archived project must be restored before migrating");
	if (isMigrating && existing) await assertNoBusySessions(ctx, existing.cwd);
	const prevSpace =
		isMigrating && existing && trusted(existing.cwd)
			? await space.get(existing.cwd).catch(() => ({}) as ProjectMeta)
			: {};
	applyProjectTrust(ctx, cwd, trusted, input, isMigrating, existing?.cwd);
	const hadRoster = current.some((p) => canonical(p.cwd) === canonical(cwd));
	await roster.add(cwd);
	let syncedGoals = false;
	try {
		if (trusted(cwd)) {
			const targetSpace = await space.get(cwd).catch(() => ({}) as ProjectMeta);
			const patch = buildSpacePatch(isMigrating, input, existing, prevSpace, targetSpace);
			if (Object.keys(patch).length > 0) await space.set(cwd, patch);
			syncedGoals = patch.items !== undefined || targetSpace.items !== undefined;
		}
		if (isMigrating && existing) await migrateSessionsToCwd(ctx, existing.cwd, cwd);
	} catch (error) {
		if (isMigrating && !hadRoster) await roster.remove(cwd).catch(() => undefined);
		throw error;
	}
	const nextGoals = input.goals !== undefined ? sanitizeGoals(input.goals) : existing?.goals;
	const row: ProjectSpace = {
		name,
		cwd,
		id: existing?.id ?? randomUUID(),
		goals: trusted(cwd) && syncedGoals ? undefined : nextGoals,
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
	let writeQueue: Promise<unknown> = Promise.resolve();
	const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
		const next = writeQueue.then(fn, fn);
		writeQueue = next.catch(() => undefined);
		return next;
	};
	const findForUpdate = async (id: unknown) => {
		const [listed, savedRows] = await Promise.all([sources.list(), sources.metadata.read()]);
		const savedRow = savedRows.find((r) => r.id === id);
		const row = listed.find((p) => p.id === id) ?? savedRow;
		if (!row) throw new NshHostError("NOT_FOUND", "Unknown project");
		return { existing: row, savedRow };
	};
	const save = async (raw: unknown, existing?: ProjectSpace, savedRow?: ProjectSpace) => {
		const { saved, clearSelected } = await persistProject(ctx, sources, raw, selected, existing, savedRow);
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
		"ops.createProject": (raw) => serialize(() => save(raw)),
		"ops.updateProject": (id, patch) =>
			serialize(async () => {
				const f = await findForUpdate(id);
				return save(patch, f.existing, f.savedRow);
			}),
		"ops.archiveProject": (id) =>
			serialize(async () => {
				const f = await findForUpdate(id);
				await save({ archived: true }, f.existing, f.savedRow);
			}),
	};
}
