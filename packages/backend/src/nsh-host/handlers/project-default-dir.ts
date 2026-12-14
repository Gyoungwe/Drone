import { realpathSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { dailyWorkspaceDir } from "../../memory/placement";
import { canonical } from "../../project/project-roster";
import { protectedRootReason } from "../../project/project-space";
import { type NshHostContext, NshHostError, type ProjectSpace } from "../types";
import { assertNoSymlinkAncestors } from "./settings-guards";
import { publicPath, resolveCanonicalPath } from "./workspace";

const MAX_SUBDIR_NAME_LEN = 80;
const MAX_UNIQUE_ATTEMPTS = 10_000;
const FORBIDDEN_NAME_CHARS = /[/\\:*?"<>|\p{Cc}]+/gu;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export interface ManagedProjectDirResult {
	cwd: string;
	autoCreated: true;
}

export function expandTilde(rawPath: string, home = homedir()): string {
	if (typeof rawPath !== "string") throw new NshHostError("INVALID_PATH", "Invalid workspace path");
	const t = rawPath.trim();
	if (t === "~") return home;
	return t.startsWith("~/") || t.startsWith("~\\") ? join(home, t.slice(2)) : t;
}

/** Fixed managed parent directory for newly created projects (`~/Documents/Drone/Projects`). */
export function defaultProjectsRoot(home?: string): string {
	if (home === undefined) {
		const envOverride = process.env.DRONE_PROJECTS_ROOT?.trim();
		if (envOverride) return resolve(expandTilde(envOverride));
	}
	return join(resolve(home ?? homedir()), "Documents", "Drone", "Projects");
}

/** Sanitize a project name into a safe single directory segment (preserving CJK & alphanumeric readability). */
export function sanitizeProjectSubdirName(name: string): string {
	const cleaned = name
		.normalize("NFC")
		.replaceAll(FORBIDDEN_NAME_CHARS, "-")
		.replaceAll(/\s+/g, " ")
		.replaceAll(/-{2,}/g, "-")
		.replaceAll(/^[\s.-]+|[\s.-]+$/g, "")
		.slice(0, MAX_SUBDIR_NAME_LEN)
		.replaceAll(/[\s.-]+$/g, "");
	if (!cleaned || cleaned === "." || cleaned === ".." || WINDOWS_RESERVED_NAME.test(cleaned)) {
		return "project";
	}
	return cleaned;
}

/**
 * Returns the resolved absolute path iff `requestedPath` is a direct child of `projectsRoot`
 * with a safe leaf segment and no `..` traversal; otherwise returns `null`.
 */
export function isDirectManagedSubdir(
	requestedPath: string,
	projectsRoot: string,
	home = homedir(),
): string | null {
	if (typeof requestedPath !== "string") return null;
	const trimmed = requestedPath.trim();
	if (!trimmed || trimmed.includes("\0")) return null;
	if (trimmed.startsWith("~") && trimmed !== "~" && !trimmed.startsWith("~/") && !trimmed.startsWith("~\\")) {
		return null;
	}
	if (trimmed.split(/[\\/]/).includes("..")) return null;
	const expandedRequested = expandTilde(trimmed, home);
	if (!isAbsolute(expandedRequested)) return null;
	const resolvedRoot = resolve(expandTilde(projectsRoot, home));
	const resolvedRequested = resolve(expandedRequested);
	if (resolvedRequested === resolvedRoot || dirname(resolvedRequested) !== resolvedRoot) return null;
	const leaf = basename(resolvedRequested);
	if (
		!leaf ||
		leaf === "." ||
		leaf === ".." ||
		/[/\\\p{Cc}]/u.test(leaf) ||
		WINDOWS_RESERVED_NAME.test(leaf)
	) {
		return null;
	}
	return resolvedRequested;
}

function foldPath(p: string): string {
	return process.platform === "darwin" || process.platform === "win32" ? p.normalize("NFC").toLowerCase() : p;
}

function assertNotProtectedProjectRoot(dir: string): void {
	const realHome = realpathSync.native(homedir());
	if (protectedRootReason(dir, realHome, canonical(dailyWorkspaceDir(realHome)))) {
		throw new NshHostError("INVALID_PATH", "Protected project root");
	}
}

async function allocateUniqueSubdir(
	projectsRoot: string,
	projectName: string,
	existingProjects: readonly ProjectSpace[],
): Promise<string> {
	const base = sanitizeProjectSubdirName(projectName);
	const occupied = new Set<string>();
	for (const project of existingProjects) {
		occupied.add(foldPath(resolve(project.cwd)));
		occupied.add(foldPath(canonical(project.cwd)));
	}
	for (let n = 1; n <= MAX_UNIQUE_ATTEMPTS; n += 1) {
		const suffix = n === 1 ? "" : `-${n}`;
		const name = `${base.slice(0, Math.max(1, MAX_SUBDIR_NAME_LEN - suffix.length))}${suffix}`;
		const candidate = join(projectsRoot, name);
		if (occupied.has(foldPath(candidate)) || occupied.has(foldPath(canonical(candidate)))) continue;
		const existingStat = await lstat(candidate).catch(() => null);
		if (existingStat !== null) continue;
		return candidate;
	}
	throw new NshHostError("CONFLICT", "Unable to allocate a unique project directory");
}

/**
 * Resolves and safely creates a managed directory under `defaultProjectsRoot(home)` for a new project.
 * Returns `null` when `rawRequested` targets a path outside the managed parent directory.
 */
export async function ensureManagedProjectDir(
	ctx: NshHostContext,
	rawRequested: string | undefined,
	projectName: string,
	existingProjects: readonly ProjectSpace[],
	home?: string,
): Promise<ManagedProjectDirResult | null> {
	if (rawRequested !== undefined && typeof rawRequested !== "string") return null;
	const projectsRoot = defaultProjectsRoot(home);
	const trimmed = rawRequested?.trim() ?? "";
	let targetDir: string;
	if (!trimmed) {
		await assertNoSymlinkAncestors(projectsRoot);
		targetDir = await allocateUniqueSubdir(projectsRoot, projectName, existingProjects);
	} else {
		const direct = isDirectManagedSubdir(trimmed, projectsRoot, home);
		if (!direct) return null;
		targetDir = direct;
	}
	await assertNoSymlinkAncestors(targetDir);
	await publicPath(ctx, await resolveCanonicalPath(targetDir), true);
	assertNotProtectedProjectRoot(targetDir);
	const preStat = await lstat(targetDir).catch(() => null);
	if (preStat?.isSymbolicLink()) throw new NshHostError("INVALID_PATH", "Symlink in path is not allowed");
	if (preStat && !preStat.isDirectory()) {
		throw new NshHostError("WORKSPACE_UNAVAILABLE", "Workspace path is not a directory");
	}
	await mkdir(targetDir, { recursive: true });
	const [realRoot, realTarget] = await Promise.all([realpath(projectsRoot), realpath(targetDir)]);
	if (realTarget === realRoot || dirname(realTarget) !== realRoot) {
		throw new NshHostError("INVALID_PATH", "Managed project directory escaped root");
	}
	await publicPath(ctx, realTarget, true);
	assertNotProtectedProjectRoot(realTarget);
	ctx.workspaceRoots.add(realTarget);
	return { cwd: realTarget, autoCreated: true };
}
