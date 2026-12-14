import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { mkdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { BUNDLED_EXTENSIONS } from "../../extensions/bundled";
import {
	type DroneSourceLockV1,
	type InstallSkillInput,
	type InstallSkillResult,
	type NshHostContext,
	NshHostError,
	type RemoveSkillInput,
	type RemoveSkillResult,
} from "../types";
import {
	assertNoSymlinkAncestors,
	assertNotProtectedDir,
	isProtectedPath,
	isWithinDirectory,
} from "./settings-guards";
import { hydrateSkillsWithUsage } from "./settings-usage";
import {
	buildInstalledSkillEntry,
	PRESET_SKILL_CATALOG_SOURCES,
	parseSkillFrontmatter,
} from "./skills-catalog-data";
import { fetchRemoteSkillBundle, type SafeFetchOptions } from "./skills-fetch";
import {
	assertSafeBundleRelativePath,
	assertUniqueBundlePaths,
	buildDroneSourceLock,
	buildScriptsReview,
	DRONE_SOURCE_LOCK_FILENAME,
	isValidSkillSlug,
	type ScannableBundleFile,
	scanBundleSecurity,
	sha256Hex,
} from "./skills-security";
import { assertPathWithinRoots, isProtectedRoot, publicPath } from "./workspace";

const BUNDLED_KEYS: ReadonlySet<string> = new Set(BUNDLED_EXTENSIONS.map((b) => b.key));
const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const NONBLOCK_FLAG = constants.O_NONBLOCK ?? 0;
const EXCL_WRITE_FLAGS =
	constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG;
const SAFE_READ_FLAGS = constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG;

function assertNoSymlinkChain(baseRoot: string, targetPath: string): void {
	let cur = resolve(targetPath);
	const root = resolve(baseRoot);
	for (;;) {
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (st?.isSymbolicLink()) {
			throw new NshHostError("INVALID_PATH", `Refused symlink in skill path: ${cur}`);
		}
		if (cur === root) break;
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
}

function writeAndVerifyNoFollow(filePath: string, content: Buffer, expectedSha: string): void {
	const fd = openSync(filePath, EXCL_WRITE_FLAGS, 0o644);
	try {
		writeFileSync(fd, content);
		if (process.platform !== "win32") fchmodSync(fd, 0o644);
	} finally {
		closeSync(fd);
	}
	const rfd = openSync(filePath, SAFE_READ_FLAGS);
	try {
		if (!fstatSync(rfd).isFile()) throw new NshHostError("INVALID_PATH", "Staged file is not a regular file");
		const actual = sha256Hex(readFileSync(rfd));
		if (actual !== expectedSha) {
			throw new NshHostError("WRITE_VERIFY_FAILED", `SHA-256 mismatch for ${filePath}`);
		}
	} finally {
		closeSync(rfd);
	}
}

async function resolveInstallRoots(
	ctx: NshHostContext,
	scope: "global" | "project",
	projectCwd?: string,
): Promise<{ baseRoot: string; skillsRoot: string }> {
	if (scope === "global") {
		const baseRoot = resolve(ctx.agentDir);
		await assertNoSymlinkAncestors(baseRoot);
		return { baseRoot, skillsRoot: join(baseRoot, "skills") };
	}
	if (
		typeof projectCwd !== "string" ||
		!projectCwd.trim() ||
		!isAbsolute(projectCwd) ||
		projectCwd.includes("\0")
	) {
		throw new NshHostError("INVALID_ARGS", "projectCwd must be an absolute path when scope is 'project'");
	}
	await assertNoSymlinkAncestors(projectCwd);
	const realCwd = await assertPathWithinRoots(projectCwd, ctx.workspaceRoots);
	const cwdInfo = lstatSync(realCwd, { throwIfNoEntry: false });
	if (!cwdInfo || cwdInfo.isSymbolicLink() || !cwdInfo.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "projectCwd must be an existing directory");
	}
	assertNotProtectedDir(realCwd);
	if (isProtectedRoot(realCwd)) {
		throw new NshHostError("INVALID_PATH", "Protected directory is not allowed for project skills");
	}
	await publicPath(ctx, realCwd, true);
	if (ctx.backend.projectTrust && !ctx.backend.projectTrust.read(realCwd).trusted) {
		throw new NshHostError("UNTRUSTED_PROJECT", "Project directory is not trusted");
	}
	return { baseRoot: realCwd, skillsRoot: join(realCwd, ".pi", "skills") };
}

function deriveSlug(explicitSlug: string | undefined, subdirPath: string, frontmatterName: string): string {
	if (explicitSlug !== undefined) {
		const trimmed = explicitSlug.trim();
		if (!isValidSkillSlug(trimmed))
			throw new NshHostError("INVALID_ARGS", `Invalid skill slug: ${explicitSlug}`);
		return trimmed;
	}
	const candidate = (subdirPath !== "." ? subdirPath.split("/").at(-1) : "") || frontmatterName || "skill";
	const clean = candidate
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z0-9._-]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "");
	if (!isValidSkillSlug(clean))
		throw new NshHostError("INVALID_ARGS", `Cannot derive safe slug from "${candidate}"`);
	return clean;
}

async function installBundleAtomically(opts: {
	baseRoot: string;
	skillsRoot: string;
	slug: string;
	files: readonly ScannableBundleFile[];
	lock: DroneSourceLockV1;
	overwrite: boolean;
}): Promise<string> {
	const targetDir = resolve(opts.skillsRoot, opts.slug);
	if (!isWithinDirectory(targetDir, opts.skillsRoot) || targetDir === resolve(opts.skillsRoot)) {
		throw new NshHostError("INVALID_PATH", "Target skill directory escapes skills root");
	}
	await mkdir(opts.baseRoot, { recursive: true });
	assertNoSymlinkChain(opts.baseRoot, opts.skillsRoot);
	await mkdir(opts.skillsRoot, { recursive: true });
	assertNoSymlinkChain(opts.baseRoot, targetDir);
	const existing = lstatSync(targetDir, { throwIfNoEntry: false });
	if (existing?.isSymbolicLink() || (existing && !existing.isDirectory())) {
		throw new NshHostError("INVALID_PATH", "Refused symlink or non-directory at target skill path");
	}
	if (existing && !opts.overwrite) {
		throw new NshHostError(
			"ALREADY_EXISTS",
			`Skill "${opts.slug}" already exists. Pass overwrite: true to replace.`,
		);
	}
	assertUniqueBundlePaths(opts.files.map((f) => f.relativePath));
	const stagingDir = join(opts.skillsRoot, `.staging-${opts.slug}-${randomUUID()}`);
	const backupDir = join(opts.skillsRoot, `.backup-${opts.slug}-${randomUUID()}`);
	let movedToBackup = false;
	let swapped = false;
	try {
		await mkdir(stagingDir, { recursive: true, mode: 0o755 });
		for (const file of opts.files) {
			const cleanRel = assertSafeBundleRelativePath(file.relativePath);
			if (basename(cleanRel).toLowerCase() === DRONE_SOURCE_LOCK_FILENAME) {
				throw new NshHostError("INVALID_PATH", "Refused forged .drone-source.json");
			}
			const dest = resolve(stagingDir, cleanRel);
			if (!isWithinDirectory(dest, stagingDir)) throw new NshHostError("INVALID_PATH", "Staged path escape");
			await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
			assertNoSymlinkChain(stagingDir, dest);
			writeAndVerifyNoFollow(dest, file.content, file.sha256);
		}
		const lockBuf = Buffer.from(`${JSON.stringify(opts.lock, null, "\t")}\n`, "utf8");
		writeAndVerifyNoFollow(join(stagingDir, DRONE_SOURCE_LOCK_FILENAME), lockBuf, sha256Hex(lockBuf));
		await assertNoSymlinkAncestors(targetDir);
		assertNoSymlinkChain(opts.baseRoot, targetDir);
		const targetNow = lstatSync(targetDir, { throwIfNoEntry: false });
		if (targetNow?.isSymbolicLink() || (targetNow && !targetNow.isDirectory())) {
			throw new NshHostError("INVALID_PATH", "Refused symlink or non-directory at target skill path");
		}
		if (targetNow) {
			if (!opts.overwrite) throw new NshHostError("ALREADY_EXISTS", `Skill "${opts.slug}" already exists`);
			await rename(targetDir, backupDir);
			movedToBackup = true;
		}
		await rename(stagingDir, targetDir);
		swapped = true;
		if (movedToBackup) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
		return targetDir;
	} catch (error) {
		await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
		if (movedToBackup && !swapped && !lstatSync(targetDir, { throwIfNoEntry: false })) {
			await rename(backupDir, targetDir).catch(() => undefined);
		}
		throw error;
	}
}

function parseInstallArgs(rawParams: unknown) {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new NshHostError("INVALID_ARGS", "Expected installSkill params object");
	}
	const params = rawParams as InstallSkillInput;
	if (typeof params.source !== "string" || !params.source.trim()) {
		throw new NshHostError("INVALID_ARGS", "installSkill requires a non-empty source");
	}
	const scope = params.scope ?? "global";
	if (scope !== "global" && scope !== "project") {
		throw new NshHostError("INVALID_ARGS", "scope must be 'global' or 'project'");
	}
	return {
		source: params.source,
		slug: params.slug,
		scope,
		projectCwd: params.projectCwd,
		previewOnly: Boolean(params.previewOnly),
		overwrite: Boolean(params.overwrite),
	};
}

function createSourceLockForInstall(params: {
	bundle: Awaited<ReturnType<typeof fetchRemoteSkillBundle>>;
	slug: string;
	hasScripts: boolean;
	license?: string;
	nowIso: string;
}) {
	const matchedSource = params.bundle.sourceRepo
		? PRESET_SKILL_CATALOG_SOURCES.find(
				(s) => s.repo.toLowerCase() === params.bundle.sourceRepo?.toLowerCase(),
			)
		: undefined;
	return buildDroneSourceLock({
		sourceId: matchedSource?.id ?? (params.bundle.sourceRepo ? "custom" : undefined),
		sourceRepo: params.bundle.sourceRepo,
		sourceUrl: params.bundle.sourceUrl,
		ref: params.bundle.ref,
		subdirPath: params.bundle.subdirPath,
		commitSha: params.bundle.commitSha,
		slug: params.slug,
		installedAt: params.nowIso,
		importedAt: params.nowIso,
		scannedAt: params.nowIso,
		hasScripts: params.hasScripts,
		license: params.license ?? matchedSource?.license,
		files: params.bundle.files,
	});
}

async function runInstallSkill(
	ctx: NshHostContext,
	fetchOpts: SafeFetchOptions,
	rawParams: unknown,
): Promise<InstallSkillResult> {
	const args = parseInstallArgs(rawParams);
	const { baseRoot, skillsRoot } = await resolveInstallRoots(ctx, args.scope, args.projectCwd);
	const bundle = await fetchRemoteSkillBundle(args.source, fetchOpts);
	const skillText =
		bundle.files.find((f) => f.relativePath.toUpperCase() === "SKILL.MD")?.content.toString("utf8") ?? "";
	const meta = parseSkillFrontmatter(skillText);
	const slug = deriveSlug(args.slug, bundle.subdirPath, meta.name);
	const securityFindings = scanBundleSecurity(bundle.files);
	const blocked = securityFindings.some((f) => f.severity === "block");
	const { hasScripts, scriptsReview } = buildScriptsReview(bundle.files);
	const baseResult: InstallSkillResult = {
		ok: !blocked,
		previewOnly: args.previewOnly,
		slug,
		name: meta.name || slug,
		description: meta.description,
		sourceRepo: bundle.sourceRepo ?? null,
		commitSha: bundle.commitSha ?? null,
		license: meta.license ?? "按仓库 LICENSE 核对",
		scope: args.scope,
		targetPath: join(skillsRoot, slug),
		fileCount: bundle.files.length,
		totalBytes: bundle.files.reduce((sum, f) => sum + f.sizeBytes, 0),
		hasScripts,
		requiresScriptApproval: true,
		scriptsReview,
		securityFindings,
		skippedUnsupported: bundle.skippedUnsupported,
		blocked,
		installedSkill: null,
	};
	if (args.previewOnly || blocked) return baseResult;
	const lock = createSourceLockForInstall({
		bundle,
		slug,
		hasScripts,
		license: meta.license,
		nowIso: new Date().toISOString(),
	});
	const targetPath = await installBundleAtomically({
		baseRoot,
		skillsRoot,
		slug,
		files: bundle.files,
		lock,
		overwrite: args.overwrite,
	});
	await ctx.backend.sessions?.reloadMcpSessions?.().catch(() => undefined);
	const entry = buildInstalledSkillEntry(slug, meta, bundle, skillText, args.scope);
	return {
		...baseResult,
		ok: true,
		targetPath,
		installedSkill: hydrateSkillsWithUsage(ctx.agentDir, [entry])[0] ?? entry,
	};
}

async function runRemoveSkill(ctx: NshHostContext, rawParams: unknown): Promise<RemoveSkillResult> {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new NshHostError("INVALID_ARGS", "Expected { id }");
	}
	const id =
		typeof (rawParams as RemoveSkillInput).id === "string" ? (rawParams as RemoveSkillInput).id.trim() : "";
	if (!id || !isValidSkillSlug(id)) throw new NshHostError("INVALID_ARGS", "Invalid skill id");
	const loaded =
		(await ctx.backend.sessions?.listSlashCommandsForCwd?.(ctx.defaultCwd).catch(() => [])) ?? [];
	const matched = loaded.find((c) => c.skill?.name === id)?.skill;
	const rawExtRoots = [...(ctx.extensionRoots ?? []), join(ctx.agentDir, "npm")];
	const realExtRoots = (await Promise.all(rawExtRoots.map((r) => realpath(r).catch(() => null)))).filter(
		(r): r is string => Boolean(r),
	);
	const extRoots = [...new Set([...rawExtRoots, ...realExtRoots])];
	if (
		BUNDLED_KEYS.has(id) ||
		matched?.source === "builtin" ||
		matched?.source.startsWith("npm:") ||
		(matched?.source && BUNDLED_KEYS.has(matched.source)) ||
		(matched?.path && extRoots.some((r) => isWithinDirectory(matched.path, r)))
	) {
		throw new NshHostError("INVALID_ARGS", "Builtin or bundled extension skills cannot be removed");
	}
	const roots = [resolve(ctx.agentDir, "skills")];
	if (
		!isProtectedRoot(ctx.defaultCwd) &&
		!isProtectedPath(ctx.defaultCwd) &&
		(!ctx.backend.projectTrust || ctx.backend.projectTrust.read(ctx.defaultCwd).trusted)
	) {
		roots.push(resolve(ctx.defaultCwd, ".pi", "skills"));
	}
	for (const root of roots) {
		const rootSt = lstatSync(root, { throwIfNoEntry: false });
		if (!rootSt) continue;
		await assertNoSymlinkAncestors(root);
		if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
			throw new NshHostError("INVALID_PATH", "Refused traversing symlinked or non-directory skills root");
		}
		const candidate = resolve(root, id);
		if (!isWithinDirectory(candidate, root) || candidate === root || isProtectedPath(candidate)) continue;
		const st = lstatSync(candidate, { throwIfNoEntry: false });
		if (!st) continue;
		await assertNoSymlinkAncestors(candidate);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new NshHostError("INVALID_PATH", "Refused removing symlink or non-directory skill path");
		}
		const skillMdSt = lstatSync(join(candidate, "SKILL.md"), { throwIfNoEntry: false });
		const lockSt = lstatSync(join(candidate, DRONE_SOURCE_LOCK_FILENAME), { throwIfNoEntry: false });
		const hasManagedMarker =
			Boolean(skillMdSt && !skillMdSt.isSymbolicLink() && skillMdSt.isFile()) ||
			Boolean(lockSt && !lockSt.isSymbolicLink() && lockSt.isFile());
		if (!hasManagedMarker) {
			throw new NshHostError("INVALID_PATH", "Refused removing unmanaged directory without SKILL.md");
		}
		await rm(candidate, { recursive: true, force: false });
		await ctx.backend.sessions?.reloadMcpSessions?.().catch(() => undefined);
		return { ok: true, removedId: id };
	}
	throw new NshHostError("NOT_FOUND", `Managed skill not found: ${id}`);
}

export function createSkillInstaller(ctx: NshHostContext, fetchOpts: SafeFetchOptions = {}) {
	return {
		installSkill: (rawParams: unknown) => runInstallSkill(ctx, fetchOpts, rawParams),
		removeSkill: (rawParams: unknown) => runRemoveSkill(ctx, rawParams),
	};
}
