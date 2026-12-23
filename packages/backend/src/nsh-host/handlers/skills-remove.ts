import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
	RemoveSkillRepoInput,
	RemoveSkillRepoResult,
	RemoveSkillScopedInput,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { BUNDLED_EXTENSIONS } from "../../extensions/bundled";
import { droneDir } from "../../storage/drone-dir";
import { privateState } from "../state";
import { type DroneSourceLockV1, type NshHostContext, NshHostError, type RemoveSkillResult } from "../types";
import { assertNoSymlinkAncestors, isProtectedPath, isWithinDirectory } from "./settings-guards";
import { safeJsonParse } from "./skills-fetch";
import { resolveInstallRoots } from "./skills-plugin-source";
import { DRONE_SOURCE_LOCK_FILENAME, isValidSkillSlug } from "./skills-security";
import { skillSummaryCacheKey } from "./skills-translate";
import { isProtectedRoot } from "./workspace";

const BUNDLED_KEYS: ReadonlySet<string> = new Set(BUNDLED_EXTENSIONS.map((b) => b.key));
const SAFE_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u;
const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MAX_LOCK_BYTES = 256 * 1024;

interface ScopedRoot {
	readonly scope: "global" | "project";
	readonly skillsRoot: string;
	readonly projectCwd?: string;
}

function normalizeRepoId(raw: string): string | null {
	const cleaned = raw
		.trim()
		.replace(/^https?:\/\/github\.com\//iu, "")
		.replace(/\.git$/iu, "")
		.replace(/\/+$/u, "");
	const match = SAFE_REPO_RE.exec(cleaned);
	if (!match) return null;
	const [, owner = "", repo = ""] = match;
	if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
	if (owner.includes("..") || repo.includes("..")) return null;
	return `${owner}/${repo}`.toLowerCase();
}

function normalizeSourceUrl(raw: string): string {
	return raw
		.trim()
		.replace(/\.git$/iu, "")
		.replace(/\/+$/u, "")
		.toLowerCase();
}

function readSourceLockStrict(dir: string): DroneSourceLockV1 | null {
	const lockPath = join(dir, DRONE_SOURCE_LOCK_FILENAME);
	const st = lstatSync(lockPath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_LOCK_BYTES) return null;
	const fd = openSync(lockPath, SAFE_READ_FLAGS);
	try {
		const parsed = safeJsonParse<Partial<DroneSourceLockV1>>(readFileSync(fd, "utf8"));
		if (parsed?.version !== 1 || typeof parsed.sourceUrl !== "string") return null;
		return parsed as DroneSourceLockV1;
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

async function resolveExtRoots(ctx: NshHostContext): Promise<string[]> {
	const raw = [...(ctx.extensionRoots ?? []), join(ctx.agentDir, "npm")];
	const real = (await Promise.all(raw.map((r) => realpath(r).catch(() => null)))).filter((r): r is string =>
		Boolean(r),
	);
	return [...new Set([...raw, ...real])];
}

function isProtectedSkillMatch(
	id: string,
	loaded: ReadonlyArray<{ skill?: { name: string; source: string; path: string; description: string } }>,
	extRoots: readonly string[],
): boolean {
	const matched = loaded.find((c) => c.skill?.name === id)?.skill;
	return Boolean(
		BUNDLED_KEYS.has(id) ||
			matched?.source === "builtin" ||
			matched?.source.startsWith("npm:") ||
			(matched?.source && BUNDLED_KEYS.has(matched.source)) ||
			(matched?.path && extRoots.some((r) => isWithinDirectory(matched.path, r))),
	);
}

async function resolveTrustedProjectRoot(
	ctx: NshHostContext,
	projectCwd: string | undefined,
): Promise<ScopedRoot> {
	const { baseRoot, skillsRoot } = await resolveInstallRoots(ctx, "project", projectCwd);
	if (!ctx.backend.projectTrust?.read(baseRoot).trusted) {
		throw new NshHostError("UNTRUSTED_PROJECT", "Project directory is not trusted");
	}
	return { scope: "project", skillsRoot, projectCwd: baseRoot };
}

async function resolveScopedRoots(
	ctx: NshHostContext,
	scope: "global" | "project" | undefined,
	projectCwd: string | undefined,
): Promise<ScopedRoot[]> {
	if (scope !== undefined && scope !== "global" && scope !== "project") {
		throw new NshHostError("INVALID_ARGS", "scope must be 'global' or 'project'");
	}
	if (scope === "global") {
		return [{ scope: "global", skillsRoot: resolve(ctx.agentDir, "skills") }];
	}
	if (scope === "project") {
		return [await resolveTrustedProjectRoot(ctx, projectCwd ?? ctx.defaultCwd)];
	}
	const roots: ScopedRoot[] = [{ scope: "global", skillsRoot: resolve(ctx.agentDir, "skills") }];
	if (projectCwd !== undefined) {
		roots.push(await resolveTrustedProjectRoot(ctx, projectCwd));
		return roots;
	}
	if (
		ctx.defaultCwd &&
		ctx.backend.projectTrust &&
		!isProtectedRoot(ctx.defaultCwd) &&
		!isProtectedPath(ctx.defaultCwd)
	) {
		try {
			roots.push(await resolveTrustedProjectRoot(ctx, ctx.defaultCwd));
		} catch {
			// Implicit defaultCwd is optional when scope is omitted; fail closed by skipping project root.
		}
	}
	return roots;
}

async function assertSafeSkillDir(root: string, slug: string): Promise<string> {
	await assertNoSymlinkAncestors(root);
	const rootSt = lstatSync(root, { throwIfNoEntry: false });
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "Refused traversing symlinked or non-directory skills root");
	}
	const candidate = resolve(root, slug);
	if (!isWithinDirectory(candidate, root) || candidate === root || isProtectedPath(candidate)) {
		throw new NshHostError("INVALID_PATH", "Refused removing skill path outside managed root");
	}
	const st = lstatSync(candidate, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "Refused removing symlink or non-directory skill path");
	}
	await assertNoSymlinkAncestors(candidate);
	const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)]);
	if (realCandidate !== resolve(realRoot, slug)) {
		throw new NshHostError("INVALID_PATH", "Refused skill path escaping skills root via symlink");
	}
	return candidate;
}

async function removeDirViaTrash(root: string, target: string, slug: string): Promise<void> {
	const trash = join(root, `.trash-${slug}-${randomUUID()}`);
	await rename(target, trash);
	await rm(trash, { recursive: true, force: false });
}

async function pruneSummaryCache(ctx: NshHostContext, keysToDelete: readonly string[]): Promise<void> {
	if (keysToDelete.length === 0) return;
	const cachePath = join(droneDir(ctx.agentDir), "nsh", "skill-summaries.json");
	if (!existsSync(cachePath)) return;
	const cache = privateState<Record<string, string>>(ctx, "skill-summaries", () => ({}));
	await cache
		.update((draft) => {
			const next = { ...draft };
			for (const key of keysToDelete) delete next[key];
			return next;
		})
		.catch(() => undefined);
}

export async function runRemoveSkill(ctx: NshHostContext, rawParams: unknown): Promise<RemoveSkillResult> {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new NshHostError("INVALID_ARGS", "Expected { id }");
	}
	const params = rawParams as RemoveSkillScopedInput;
	const id = typeof params.id === "string" ? params.id.trim() : "";
	if (!id || !isValidSkillSlug(id)) throw new NshHostError("INVALID_ARGS", "Invalid skill id");
	const cwd = params.projectCwd ?? ctx.defaultCwd;
	const [loaded, extRoots] = await Promise.all([
		ctx.backend.sessions?.listSlashCommandsForCwd?.(cwd).catch(() => []) ?? [],
		resolveExtRoots(ctx),
	]);
	if (isProtectedSkillMatch(id, loaded, extRoots)) {
		throw new NshHostError("INVALID_ARGS", "Builtin or bundled extension skills cannot be removed");
	}
	const roots = await resolveScopedRoots(ctx, params.scope, params.projectCwd);
	for (const entry of roots) {
		if (!lstatSync(entry.skillsRoot, { throwIfNoEntry: false })) continue;
		const candidate = resolve(entry.skillsRoot, id);
		if (!lstatSync(candidate, { throwIfNoEntry: false })) continue;
		const verified = await assertSafeSkillDir(entry.skillsRoot, id);
		const skillMdSt = lstatSync(join(verified, "SKILL.md"), { throwIfNoEntry: false });
		const lockSt = lstatSync(join(verified, DRONE_SOURCE_LOCK_FILENAME), { throwIfNoEntry: false });
		const hasManagedMarker =
			Boolean(skillMdSt && !skillMdSt.isSymbolicLink() && skillMdSt.isFile()) ||
			Boolean(lockSt && !lockSt.isSymbolicLink() && lockSt.isFile());
		if (!hasManagedMarker) {
			throw new NshHostError("INVALID_PATH", "Refused removing unmanaged directory without SKILL.md");
		}
		await removeDirViaTrash(entry.skillsRoot, verified, id);
		const matched = loaded.find((c) => c.skill?.name === id)?.skill;
		if (matched) await pruneSummaryCache(ctx, [skillSummaryCacheKey(matched)]);
		await ctx.backend.sessions
			?.reloadMcpSessions?.(entry.scope === "project" ? entry.projectCwd : undefined)
			.catch(() => undefined);
		return { ok: true, removedId: id };
	}
	throw new NshHostError("NOT_FOUND", `Managed skill not found: ${id}`);
}

function lockMatchesRepo(lock: DroneSourceLockV1, repoNorm: string, sourceUrlNorm?: string): boolean {
	const lockRepoNorm = lock.sourceRepo ? normalizeRepoId(lock.sourceRepo) : null;
	const lockUrlNorm = normalizeSourceUrl(lock.sourceUrl);
	if (lockRepoNorm) {
		if (lockRepoNorm !== repoNorm) return false;
		if (!sourceUrlNorm) return true;
		return lockUrlNorm === sourceUrlNorm || lockUrlNorm.startsWith(`${sourceUrlNorm}/`);
	}
	if (sourceUrlNorm) {
		return lockUrlNorm === sourceUrlNorm || lockUrlNorm.startsWith(`${sourceUrlNorm}/`);
	}
	return false;
}

async function collectRepoCandidates(
	roots: readonly ScopedRoot[],
	repoNorm: string,
	sourceUrlNorm: string | undefined,
	loaded: ReadonlyArray<{ skill?: { name: string; source: string; path: string; description: string } }>,
	extRoots: readonly string[],
) {
	const candidates: Array<{ root: ScopedRoot; slug: string; path: string }> = [];
	const skipped: string[] = [];
	for (const entry of roots) {
		const rootSt = lstatSync(entry.skillsRoot, { throwIfNoEntry: false });
		if (!rootSt) continue;
		await assertNoSymlinkAncestors(entry.skillsRoot);
		if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
			throw new NshHostError("INVALID_PATH", "Refused traversing symlinked or non-directory skills root");
		}
		for (const slug of readdirSync(entry.skillsRoot)) {
			if (!isValidSkillSlug(slug)) continue;
			const dir = resolve(entry.skillsRoot, slug);
			const st = lstatSync(dir, { throwIfNoEntry: false });
			if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
			const lock = readSourceLockStrict(dir);
			if (!lock || !lockMatchesRepo(lock, repoNorm, sourceUrlNorm)) continue;
			if (isProtectedSkillMatch(slug, loaded, extRoots)) {
				skipped.push(slug);
				continue;
			}
			candidates.push({ root: entry, slug, path: await assertSafeSkillDir(entry.skillsRoot, slug) });
		}
	}
	return { candidates, skipped };
}

export async function runRemoveSkillRepo(
	ctx: NshHostContext,
	rawParams: unknown,
): Promise<RemoveSkillRepoResult> {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new NshHostError("INVALID_ARGS", "Expected { repoId }");
	}
	const params = rawParams as RemoveSkillRepoInput;
	const repoNorm = typeof params.repoId === "string" ? normalizeRepoId(params.repoId) : null;
	if (!repoNorm) throw new NshHostError("INVALID_ARGS", "Invalid repoId: expected 'owner/repo'");
	const sourceUrlNorm =
		typeof params.sourceUrl === "string" && params.sourceUrl.trim()
			? normalizeSourceUrl(params.sourceUrl)
			: undefined;
	const cwd = params.projectCwd ?? ctx.defaultCwd;
	const [roots, loaded, extRoots] = await Promise.all([
		resolveScopedRoots(ctx, params.scope, params.projectCwd),
		ctx.backend.sessions?.listSlashCommandsForCwd?.(cwd).catch(() => []) ?? [],
		resolveExtRoots(ctx),
	]);
	const { candidates, skipped } = await collectRepoCandidates(
		roots,
		repoNorm,
		sourceUrlNorm,
		loaded,
		extRoots,
	);
	if (candidates.length === 0 && skipped.length === 0) {
		throw new NshHostError("NOT_FOUND", `No installed skills found for repository: ${params.repoId}`);
	}
	const skipField = skipped.length > 0 ? { skipped } : {};
	if (params.dryRun) {
		return {
			ok: true,
			repoId: params.repoId,
			removedSkillIds: candidates.map((c) => c.slug),
			removedCount: 0,
			...skipField,
		};
	}
	const removedSkillIds: string[] = [];
	const cacheKeys: string[] = [];
	const touchedScopes = new Set<string | undefined>();
	for (const item of candidates) {
		await removeDirViaTrash(item.root.skillsRoot, item.path, item.slug);
		removedSkillIds.push(item.slug);
		touchedScopes.add(item.root.scope === "project" ? item.root.projectCwd : undefined);
		const matched = loaded.find((c) => c.skill?.name === item.slug)?.skill;
		if (matched) cacheKeys.push(skillSummaryCacheKey(matched));
	}
	await pruneSummaryCache(ctx, cacheKeys);
	for (const reloadCwd of touchedScopes) {
		await ctx.backend.sessions?.reloadMcpSessions?.(reloadCwd).catch(() => undefined);
	}
	return {
		ok: true,
		repoId: params.repoId,
		removedSkillIds,
		removedCount: removedSkillIds.length,
		...skipField,
	};
}

export function createSkillRepoRemover(ctx: NshHostContext) {
	return {
		"settings.removeSkillRepo": (rawParams: unknown) => runRemoveSkillRepo(ctx, rawParams),
	};
}
