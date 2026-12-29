import { constants, existsSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type LoadedSkill, npmPackageName } from "@drone/shared";
import { BUNDLED_EXTENSIONS } from "../../extensions/bundled";
import { archiveRedundant, listArchives, restoreArchive } from "../../plugins/redundancy-archive";
import { auditRedundancy } from "../../plugins/redundancy-auditor";
import { privateState } from "../state";
import { type NshHostContext, NshHostError, type RpcHandler, type SkillCatalogEntry } from "../types";
import { type ProjectScope, resolveProjectScope } from "./project-scope";
import {
	assertNoSymlinkAncestors,
	isProtectedPath,
	isPrototypeKey,
	isWithinDirectory,
} from "./settings-guards";
import { hydrateSkillsWithUsage } from "./settings-usage";
import { createSkillCatalogBrowser } from "./skills-catalog";
import { createSkillInstaller } from "./skills-install";
import { createSkillRepoUpdater, parseOwnerRepo, readLockFileSync } from "./skills-repo-update";
import { DRONE_SOURCE_LOCK_FILENAME } from "./skills-security";
import {
	AUTO_TRANSLATE_LIMIT,
	createSkillTranslator,
	isChineseSummary,
	readCachedSummary,
	resolveSkillSummaryModel,
	type SkillSummaryCache,
	translateSkillBatch,
} from "./skills-translate";

const MAX_SKILL_MARKDOWN_BYTES = 64 * 1024;
const OWN_SKILLS_REPO = "Gyoungwe/drone-plugins";
const BUNDLED_KEYS: ReadonlySet<string> = new Set(BUNDLED_EXTENSIONS.map((b) => b.key));

function normalizeSkillRepo(s: LoadedSkill): string {
	const rawRepo = s.repository?.trim();
	if (rawRepo && (/^https?:\/\//i.test(rawRepo) || /^[^/\s]+\/[^/\s]+$/.test(rawRepo))) {
		return rawRepo;
	}
	const src = s.source ?? "";
	if (
		src.startsWith("npm:@gyoungwe/") ||
		src.includes("@gyoungwe/") ||
		src === "builtin" ||
		BUNDLED_KEYS.has(src) ||
		(typeof s.path === "string" &&
			(s.path.includes("@gyoungwe") || [...BUNDLED_KEYS].some((k) => s.path.includes(k))))
	) {
		return OWN_SKILLS_REPO;
	}
	return rawRepo || src;
}

/** Pi's shared `.agents/skills` roots: the user's, and (trusted projects) every ancestor's up to the git root. */
export function sharedAgentSkillRoots(scope: ProjectScope, home = homedir()): string[] {
	const roots = [join(home, ".agents", "skills")];
	if (!scope.projectTrusted) return roots;
	for (let dir = scope.cwd; ; dir = dirname(dir)) {
		roots.push(join(dir, ".agents", "skills"));
		if (existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
	}
	return roots;
}

async function allowedSkillRoots(
	ctx: NshHostContext,
	scope: ProjectScope,
): Promise<{
	roots: string[];
	agentReal: string | null;
	allowedAgentSubdirs: string[];
}> {
	const agentNpm = join(ctx.agentDir, "npm");
	const agentSkills = join(ctx.agentDir, "skills");
	const candidates = [
		...(ctx.extensionRoots ?? []),
		agentNpm,
		agentSkills,
		...(scope.projectTrusted ? [scope.cwd] : []),
		...ctx.workspaceRoots,
	];
	const roots: string[] = [];
	for (const candidate of candidates) {
		if (!candidate || !existsSync(candidate)) continue;
		const real = await realpath(candidate).catch(() => null);
		if (real) roots.push(real);
	}
	// Shared `.agents/skills` roots must not symlink-escape outside their own path.
	for (const candidate of sharedAgentSkillRoots(scope)) {
		if (!candidate || !existsSync(candidate)) continue;
		const noLink = await assertNoSymlinkAncestors(candidate).then(
			() => true,
			() => false,
		);
		if (!noLink) continue;
		const real = await realpath(candidate).catch(() => null);
		if (real) roots.push(real);
	}
	const agentReal = existsSync(ctx.agentDir) ? await realpath(ctx.agentDir).catch(() => null) : null;
	const allowedAgentSubdirs: string[] = [];
	for (const sub of [agentNpm, agentSkills]) {
		if (!existsSync(sub)) continue;
		const real = await realpath(sub).catch(() => null);
		if (real) allowedAgentSubdirs.push(real);
	}
	return { roots, agentReal, allowedAgentSubdirs };
}

async function readSkillMarkdown(
	s: LoadedSkill,
	bounds: { roots: readonly string[]; agentReal: string | null; allowedAgentSubdirs: readonly string[] },
): Promise<string> {
	const fallback = s.description;
	const rawPath = s.path;
	if (typeof rawPath !== "string" || !rawPath.trim() || !isAbsolute(rawPath) || rawPath.includes("\0")) {
		return fallback;
	}
	const fileName = basename(rawPath).toLowerCase();
	if (!fileName.endsWith(".md")) return fallback;
	const noLink = await assertNoSymlinkAncestors(rawPath).then(
		() => true,
		() => false,
	);
	if (!noLink) return fallback;
	const real = await realpath(rawPath).catch(() => null);
	if (!real) return fallback;
	if (!bounds.roots.some((root) => isWithinDirectory(real, root))) return fallback;
	if (isProtectedPath(dirname(real))) return fallback;
	// Even if defaultCwd is an ancestor of agentDir (e.g. HOME), never read private files inside agentDir.
	if (
		bounds.agentReal &&
		isWithinDirectory(real, bounds.agentReal) &&
		!bounds.allowedAgentSubdirs.some((sub) => isWithinDirectory(real, sub))
	) {
		return fallback;
	}
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	const fh = await open(real, flags).catch(() => null);
	if (!fh) return fallback;
	try {
		const info = await fh.stat();
		if (!info.isFile() || info.size === 0 || info.size > MAX_SKILL_MARKDOWN_BYTES) return fallback;
		const buf = Buffer.allocUnsafe(MAX_SKILL_MARKDOWN_BYTES + 1);
		let total = 0;
		while (total <= MAX_SKILL_MARKDOWN_BYTES) {
			const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
			if (bytesRead === 0) break;
			total += bytesRead;
		}
		if (total === 0 || total > MAX_SKILL_MARKDOWN_BYTES) return fallback;
		const text = buf.subarray(0, total).toString("utf8");
		return text.trim() ? text : fallback;
	} catch {
		return fallback;
	} finally {
		await fh.close().catch(() => undefined);
	}
}

/** Bundled or host-package skills only; a third-party `npm:` skill the user installed is not builtin. */
function isProtectedLoadedSkill(s: LoadedSkill, extRoots: readonly string[]): boolean {
	const src = s.source ?? "";
	return (
		BUNDLED_KEYS.has(s.name) ||
		src === "builtin" ||
		src.startsWith("npm:@gyoungwe/") ||
		BUNDLED_KEYS.has(src) ||
		(typeof s.path === "string" && extRoots.some((r) => isWithinDirectory(s.path, r)))
	);
}

async function resolveSkillClassificationRoots(ctx: NshHostContext, scope: ProjectScope) {
	const rawExtRoots = [...(ctx.extensionRoots ?? []), join(ctx.agentDir, "npm", "node_modules", "@gyoungwe")];
	const globalSkillsRaw = resolve(ctx.agentDir, "skills");
	const projectSkillsRaw = scope.projectTrusted ? resolve(scope.cwd, ".pi", "skills") : null;
	const sharedRaw = sharedAgentSkillRoots(scope).map((r) => resolve(r));
	const safeReal = async (dir: string | null): Promise<string | null> => {
		if (!dir || !existsSync(dir)) return null;
		const noLink = await assertNoSymlinkAncestors(dir).then(
			() => true,
			() => false,
		);
		if (!noLink) return null;
		return realpath(dir).catch(() => null);
	};
	const [realExtRoots, globalReal, projectReal, sharedReals] = await Promise.all([
		Promise.all(
			rawExtRoots.map((r) => (existsSync(r) ? realpath(r).catch(() => null) : Promise.resolve(null))),
		),
		safeReal(globalSkillsRaw),
		safeReal(projectSkillsRaw),
		Promise.all(
			sharedRaw.map((r) => (existsSync(r) ? realpath(r).catch(() => null) : Promise.resolve(null))),
		),
	]);
	const extRoots = [...new Set([...rawExtRoots, ...realExtRoots.filter((r): r is string => Boolean(r))])];
	const projectRoots = projectSkillsRaw ? [projectSkillsRaw, ...(projectReal ? [projectReal] : [])] : [];
	const sharedRoots = [...new Set([...sharedRaw, ...sharedReals.filter((r): r is string => Boolean(r))])];
	const managedRoots = [
		...(globalReal ? [globalReal] : [globalSkillsRaw]),
		...(projectReal ? [projectReal] : projectSkillsRaw ? [projectSkillsRaw] : []),
	];
	return { extRoots, projectRoots, managedRoots, sharedRoots };
}

async function isRemovableSkillPath(
	rawPath: unknown,
	managedRoots: readonly string[],
	sharedRoots: readonly string[],
): Promise<boolean> {
	if (typeof rawPath !== "string" || !rawPath.trim() || !isAbsolute(rawPath) || rawPath.includes("\0")) {
		return false;
	}
	const resolvedPath = resolve(rawPath);
	if (sharedRoots.some((root) => isWithinDirectory(resolvedPath, root))) return false;
	const noLink = await assertNoSymlinkAncestors(resolvedPath).then(
		() => true,
		() => false,
	);
	if (!noLink) return false;
	const canonical = (await realpath(resolvedPath).catch(() => null)) ?? resolvedPath;
	if (sharedRoots.some((root) => isWithinDirectory(canonical, root))) return false;
	return managedRoots.some((root) => isWithinDirectory(canonical, root));
}

async function buildSkillEntries(
	ctx: NshHostContext,
	rows: readonly LoadedSkill[],
	saved: Record<string, string>,
	scope: ProjectScope,
): Promise<SkillCatalogEntry[]> {
	const [bounds, { extRoots, projectRoots, managedRoots, sharedRoots }] = await Promise.all([
		allowedSkillRoots(ctx, scope),
		resolveSkillClassificationRoots(ctx, scope),
	]);
	return Promise.all(
		rows.map(async (s) => {
			const translated = readCachedSummary(saved, s);
			const zh = isChineseSummary(s.description);
			const detailMarkdown = await readSkillMarkdown(s, bounds);
			const isProtected = isProtectedLoadedSkill(s, extRoots);
			const inManagedRoot = await isRemovableSkillPath(s.path, managedRoots, sharedRoots);
			const lock =
				inManagedRoot && typeof s.path === "string"
					? readLockFileSync(join(dirname(s.path), DRONE_SOURCE_LOCK_FILENAME))
					: null;
			const githubRepo = lock?.sourceRepo ? parseOwnerRepo(lock.sourceRepo) : null;
			const source = isProtected
				? "builtin"
				: s.scope === "project" ||
						(typeof s.path === "string" && projectRoots.some((r) => isWithinDirectory(resolve(s.path), r)))
					? "project"
					: "user";
			const version = githubRepo && lock?.commitSha ? lock.commitSha.slice(0, 8) : (s.repositoryCommit ?? "");
			const repo = githubRepo ? githubRepo.normalized : normalizeSkillRepo(s);
			return {
				id: s.name,
				name: s.name,
				repo,
				version,
				summarySource: zh ? "zh" : translated ? "generated" : "original",
				summaryZh: zh ? s.description : (translated ?? s.description),
				summaryEn: s.description,
				detailMarkdown,
				updatable: Boolean((s.source.startsWith("npm:") && npmPackageName(s.source)) || githubRepo),
				source,
				removable: !isProtected && inManagedRoot,
			};
		}),
	);
}

async function listSkillsEntries(
	ctx: NshHostContext,
	catalog: (cwd: string) => Promise<LoadedSkill[]>,
	cache: SkillSummaryCache,
	scope: ProjectScope,
): Promise<SkillCatalogEntry[]> {
	const [rows, saved] = await Promise.all([catalog(scope.cwd), cache.read()]);
	const pending = rows.filter(
		(s) => s.description && !isChineseSummary(s.description) && !readCachedSummary(saved, s),
	);
	if (pending.length > 0 && pending.length <= AUTO_TRANSLATE_LIMIT && (await resolveSkillSummaryModel(ctx))) {
		await translateSkillBatch(ctx, pending, cache, saved);
	}
	return buildSkillEntries(ctx, rows, saved, scope);
}

function assertPlainRecord(raw: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
	const proto = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.getPrototypeOf(raw) : false;
	if (proto !== Object.prototype && proto !== null)
		throw new NshHostError("INVALID_ARGS", "Expected plain object");
	const allowed = new Set(allowedKeys);
	for (const k of Object.keys(raw as Record<string, unknown>))
		if (isPrototypeKey(k) || !allowed.has(k)) throw new NshHostError("INVALID_ARGS", `Unexpected key: ${k}`);
	return raw as Record<string, unknown>;
}
function parseIdList(raw: unknown, req: boolean): readonly string[] | undefined {
	if (raw === undefined && !req) return undefined;
	if (!Array.isArray(raw) || !raw.length || raw.some((v) => typeof v !== "string" || !v.trim()))
		throw new NshHostError("INVALID_ARGS", "itemIds must be a non-empty string array");
	return raw.map((v: string) => v.trim());
}
function createRedundancyHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const reload = async () => {
		const fn = ctx.backend.sessions?.reloadMcpSessions;
		if (!fn) return {};
		try {
			const reloadReceipt = await fn();
			const reloadError = reloadReceipt?.failed.length
				? reloadReceipt.failed.map((f) => `${f.sessionId}: ${f.error}`).join("; ")
				: undefined;
			return { ...(reloadReceipt ? { reloadReceipt } : {}), ...(reloadError ? { reloadError } : {}) };
		} catch (err) {
			return { reloadError: err instanceof Error ? err.message : String(err) };
		}
	};
	return {
		"skills.auditRedundancy": async (p?: unknown) => {
			if (p !== undefined) assertPlainRecord(p, []);
			return { ...auditRedundancy(ctx.agentDir), archives: await listArchives(ctx.agentDir) };
		},
		"skills.archiveRedundant": async (p?: unknown) => ({
			...(await archiveRedundant(
				ctx.agentDir,
				parseIdList(assertPlainRecord(p, ["itemIds"]).itemIds, true) ?? [],
			)),
			...(await reload()),
		}),
		"skills.restoreArchive": async (p?: unknown) => {
			const rec = assertPlainRecord(p, ["archiveId", "itemIds"]);
			if (typeof rec.archiveId !== "string" || !rec.archiveId.trim())
				throw new NshHostError("INVALID_ARGS", "archiveId required");
			return {
				...(await restoreArchive(ctx.agentDir, rec.archiveId.trim(), parseIdList(rec.itemIds, false))),
				...(await reload()),
			};
		},
	};
}

export function skillSettings(ctx: NshHostContext): Record<string, RpcHandler> {
	const cache = privateState<Record<string, string>>(ctx, "skill-summaries", () => ({}));
	// The same loader as the session (askTrust:false): an untrusted project contributes no skills.
	const catalog = async (cwd = ctx.defaultCwd) =>
		((await ctx.backend.sessions?.listSlashCommandsForCwd(cwd)) ?? []).flatMap((c) =>
			c.skill ? [c.skill] : [],
		);
	const defaultScope = () => resolveProjectScope(ctx, undefined, ctx.defaultCwd);
	const skills = (rawCwd?: unknown) =>
		listSkillsEntries(ctx, catalog, cache, resolveProjectScope(ctx, rawCwd, ctx.defaultCwd));
	const translateSkills = createSkillTranslator(
		ctx,
		() => catalog(),
		cache,
		async (rows, saved) =>
			hydrateSkillsWithUsage(ctx.agentDir, await buildSkillEntries(ctx, rows, saved, defaultScope())),
	);
	const { installSkill, removeSkill } = createSkillInstaller(ctx);
	const repoUpdater = createSkillRepoUpdater(ctx);
	const findUpdated = async (skillId: string) => {
		const updated = (await skills()).find((s) => s.id === skillId);
		if (!updated) throw Error("Updated skill missing");
		return updated;
	};
	return {
		"settings.listSkills": skills,
		"settings.translateSkills": translateSkills,
		"settings.browseSkillCatalog": createSkillCatalogBrowser(ctx),
		"settings.installSkill": installSkill,
		"settings.removeSkill": removeSkill,
		...repoUpdater,
		...createRedundancyHandlers(ctx),
		"settings.updateSkill": async (id) => {
			const skillId = typeof id === "string" ? id.trim() : "";
			const entry = (await catalog()).find((s) => s.name === skillId);
			const name = entry?.source.startsWith("npm:") && npmPackageName(entry.source);
			if (name) {
				const receipt = await ctx.backend.packages?.updatePackage(name);
				if (receipt?.status !== "succeeded")
					throw new NshHostError("UPDATE_FAILED", "Skill package update failed");
				await ctx.backend.sessions?.reloadMcpSessions?.();
				return findUpdated(skillId);
			}
			const ghRes = (await repoUpdater["skills.update"]?.({ ids: [skillId], previewOnly: false })) as {
				updated: readonly string[];
				skipped: readonly string[];
				failed: ReadonlyArray<{ name: string; error: string }>;
			};
			if (ghRes.failed.length)
				throw new NshHostError("UPDATE_FAILED", ghRes.failed[0]?.error || "GitHub skill update failed");
			if (!ghRes.updated.length && !ghRes.skipped.length)
				throw new NshHostError("UPDATE_UNAVAILABLE", "Skill has no updatable package");
			return findUpdated(skillId);
		},
	};
}
