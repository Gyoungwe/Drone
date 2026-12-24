import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { atomicWriteFile } from "../../atomic-write";
import { dailyWorkspaceDir } from "../../memory/placement";
import { canonical as canonicalPath, PROJECT_ROSTER_FILE } from "../../project/project-roster";
import { protectedRootReason } from "../../project/project-space";
import { droneDir } from "../../storage/drone-dir";
import {
	type FileDiffPreview,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type WorkspaceEntry,
} from "../types";
import { readWorkspaceImageThumbnail } from "./workspace-image-thumbnail";
import { createWorkspaceOsHandlers } from "./workspace-os-actions";
import {
	matchesCanonicalOrDarwinAlias,
	normalizeWorkspacePathInput,
	parseWorkspaceReadArgs,
	pickUniqueActiveWorkspaceRoot,
} from "./workspace-path-resolve";
import { searchWorkspaceFiles } from "./workspace-search";
import { trustedReadOnlyVaultRoots } from "./workspace-vault-roots";

type WorkspaceListEntry = WorkspaceEntry & { readonly absolutePath?: string };

const writeQueues = new Map<string, Promise<void>>();

export async function writeChecked(path: string, content: string, roots: Iterable<string>) {
	const verified = await assertPathWithinRoots(path, roots);
	if (verified !== path) throw new NshHostError("INVALID_PATH", "Path changed");
	const prev = writeQueues.get(verified) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const tail = prev.then(() => gate);
	writeQueues.set(verified, tail);
	await prev;
	try {
		if ((await assertPathWithinRoots(path, roots)) !== path)
			throw new NshHostError("INVALID_PATH", "Path changed");
		await atomicWriteFile(path, content, {
			mode: 0o600,
			beforeCommit: async () => {
				if ((await assertPathWithinRoots(path, roots)) !== path) throw new Error("Path changed before write");
			},
		});
		if ((await readFile(path, "utf8")) !== content) throw new Error("Write verification failed");
	} finally {
		release();
		if (writeQueues.get(verified) === tail) writeQueues.delete(verified);
	}
}

const MAX_READ_BYTES = 8 * 1024 * 1024;

export async function readBounded(path: string) {
	const info = await stat(path);
	if (!info.isFile() || info.size > MAX_READ_BYTES)
		throw new NshHostError("INVALID_FILE", "Only regular files up to 8 MiB are supported");
	return readFile(path, "utf8");
}
function isWithinRoot(candidate: string, root: string): boolean {
	if (candidate === root) return true;
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate.startsWith(prefix);
}

/**
 * Resolves the canonical `realpath` of `targetPath` even when the leaf file does
 * not exist yet (by resolving the nearest existing ancestor and re-appending tail segments).
 */
export async function resolveCanonicalPath(targetPath: string): Promise<string> {
	const abs = resolve(targetPath);
	const trailing: string[] = [];
	let current = abs;
	while (!lstatSync(current, { throwIfNoEntry: false })) {
		const parent = dirname(current);
		if (parent === current) break;
		trailing.unshift(current.slice(parent.length).replace(/^[\\/]+/, ""));
		current = parent;
	}
	const realBase = await realpath(current);
	return trailing.length > 0 ? join(realBase, ...trailing) : realBase;
}

/**
 * Enforces strict workspace confinement via `realpath`: rejects relative traversal,
 * NUL bytes, and symlink escapes outside the registered workspace roots.
 */
export async function assertPathWithinRoots(
	targetPath: string,
	allowedRoots: Iterable<string>,
): Promise<string> {
	if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
		throw new NshHostError("INVALID_PATH", "Invalid workspace path");
	}
	if (!isAbsolute(targetPath)) {
		throw new NshHostError("INVALID_PATH", "Workspace path must be absolute");
	}
	const resolvedTarget = await resolveCanonicalPath(targetPath);
	for (const rawRoot of allowedRoots) {
		if (!rawRoot || !existsSync(rawRoot)) continue;
		const realRoot = await realpath(rawRoot);
		if (isWithinRoot(resolvedTarget, realRoot)) {
			return resolvedTarget;
		}
	}
	throw new NshHostError("PATH_OUTSIDE_WORKSPACE", `Path is outside allowed workspace roots: ${targetPath}`);
}

/** A broad workspace such as HOME must never grant file access to Pi's credential store. */
export async function publicPath(ctx: NshHostContext, path: string, recursive = false) {
	// realpath only canonicalizes existing segments; fold the rest on case-insensitive volumes.
	const fold = (p: string) =>
		process.platform === "darwin" || process.platform === "win32" ? p.normalize("NFC").toLowerCase() : p;
	const agent = fold(await resolveCanonicalPath(ctx.agentDir));
	const target = fold(path);
	if (isWithinRoot(target, agent) || (recursive && isWithinRoot(agent, target)))
		throw new NshHostError("PRIVATE_PATH", "Pi agent storage is private");
	return path;
}

export async function workspacePath(ctx: NshHostContext, path: string, recursive = false) {
	return publicPath(ctx, await assertPathWithinRoots(path, ctx.workspaceRoots), recursive);
}

const PROTECTED_SYSTEM_ROOTS = new Set([
	"/",
	"/etc",
	"/usr",
	"/bin",
	"/sbin",
	"/var",
	"/tmp",
	"/opt",
	"/dev",
	"/proc",
	"/sys",
	"/boot",
	"/lib",
	"/root",
	"/home",
	"/private",
	"/private/etc",
	"/private/var",
	"/private/tmp",
	"/system",
	"/library",
	"/applications",
	"/users",
	"/volumes",
]);

export function isProtectedRoot(root: string): boolean {
	const normRoot = resolve(root);
	const home = realpathSync.native(homedir());
	const rawDaily = dailyWorkspaceDir(home);
	const canonDaily = canonicalPath(rawDaily);
	const tmp = realpathSync.native(tmpdir());
	const fRoot = foldPath(normRoot);
	const fHome = foldPath(home);
	const fRootPrefix = fRoot.endsWith(sep) ? fRoot : `${fRoot}${sep}`;
	if (fRoot === fHome || fHome.startsWith(fRootPrefix)) return true;
	if (normRoot === parse(normRoot).root || PROTECTED_SYSTEM_ROOTS.has(fRoot)) return true;
	if (process.platform === "win32") {
		const winRoot = process.env.SystemRoot?.trim();
		if (winRoot && fRoot === foldPath(resolve(winRoot))) return true;
	}
	if (fRoot === foldPath(tmp)) return true;
	for (const d of [rawDaily, canonDaily]) {
		const fDaily = foldPath(d);
		if (fRoot === fDaily || fRoot.startsWith(`${fDaily}${sep}`)) return true;
	}
	return Boolean(protectedRootReason(normRoot, home, canonDaily));
}

const MAX_PROJECT_INDEX_BYTES = 1024 * 1024;

function isPlainDir(dir: string): boolean {
	const info = lstatSync(dir, { throwIfNoEntry: false });
	return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

async function readBoundedPlainJson(filePath: string): Promise<unknown> {
	const info = lstatSync(filePath, { throwIfNoEntry: false });
	if (!info || info.isSymbolicLink() || !info.isFile() || info.size > MAX_PROJECT_INDEX_BYTES) return null;
	try {
		return JSON.parse(await readFile(filePath, "utf8")) as unknown;
	} catch {
		return null;
	}
}

async function readRawRosterProjects(agentDir: string): Promise<string[]> {
	const dir = droneDir(agentDir);
	if (!isPlainDir(dir)) return [];
	const parsed = (await readBoundedPlainJson(join(dir, PROJECT_ROSTER_FILE))) as {
		v?: unknown;
		projects?: unknown;
	} | null;
	if (parsed?.v !== 1 || !Array.isArray(parsed.projects)) return [];
	return parsed.projects.filter((p): p is string => typeof p === "string");
}

async function readRawSavedProjects(agentDir: string): Promise<unknown[]> {
	const dir = droneDir(agentDir);
	const nshDir = join(dir, "nsh");
	if (!isPlainDir(dir) || !isPlainDir(nshDir)) return [];
	const parsed = await readBoundedPlainJson(join(nshDir, "projects.json"));
	return Array.isArray(parsed) ? parsed : [];
}

export async function trustedPersistedProjectRoots(ctx: NshHostContext): Promise<string[]> {
	const trust = ctx.backend.projectTrust;
	if (!trust) return [];
	const [rosterPaths, savedRows] = await Promise.all([
		readRawRosterProjects(ctx.agentDir),
		readRawSavedProjects(ctx.agentDir),
	]);
	const archivedCwds = new Set<string>();
	const activeSavedCwds: string[] = [];
	for (const row of savedRows) {
		if (!row || typeof row !== "object" || Array.isArray(row)) continue;
		const rec = row as { cwd?: unknown; archived?: unknown };
		if (typeof rec.cwd !== "string" || !rec.cwd.trim() || rec.cwd.includes("\0")) continue;
		const normCwd = isAbsolute(rec.cwd) ? resolve(rec.cwd) : rec.cwd;
		if (rec.archived) {
			archivedCwds.add(foldPath(rec.cwd));
			archivedCwds.add(foldPath(normCwd));
			const canon = canonicalPath(normCwd);
			if (canon) archivedCwds.add(foldPath(canon));
		} else {
			activeSavedCwds.push(rec.cwd);
		}
	}
	const candidates = new Set<string>([...rosterPaths, ...activeSavedCwds]);
	const allowed: string[] = [];
	const seen = new Set<string>();
	for (const raw of candidates) {
		if (typeof raw !== "string" || !raw.trim() || raw.includes("\0") || !isAbsolute(raw)) continue;
		const normalized = resolve(raw);
		const info = lstatSync(normalized, { throwIfNoEntry: false });
		if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
		let real: string;
		try {
			real = realpathSync(normalized);
		} catch {
			continue;
		}
		if (
			!matchesCanonicalOrDarwinAlias(normalized, real, foldPath) ||
			archivedCwds.has(foldPath(real)) ||
			isProtectedRoot(real)
		)
			continue;
		if (!trust.read(real).trusted) continue;
		const safe = await publicPath(ctx, real, true).catch(() => "");
		const key = safe ? foldPath(safe) : "";
		if (safe && !seen.has(key)) {
			seen.add(key);
			allowed.push(safe);
		}
	}
	return allowed;
}

export async function readOnlyWorkspacePath(ctx: NshHostContext, rawPath: string): Promise<string> {
	const normalized = normalizeWorkspacePathInput(rawPath);
	try {
		return await workspacePath(ctx, normalized);
	} catch (error) {
		if (!(error instanceof NshHostError) || error.code !== "PATH_OUTSIDE_WORKSPACE") throw error;
		const [projectRoots, vaultRoots] = await Promise.all([
			trustedPersistedProjectRoots(ctx),
			trustedReadOnlyVaultRoots(ctx),
		]);
		const trustedRoots = [...projectRoots, ...vaultRoots];
		if (trustedRoots.length === 0) throw error;
		return publicPath(ctx, await assertPathWithinRoots(normalized, trustedRoots));
	}
}

export async function resolveReadFilePath(
	ctx: NshHostContext,
	rawPath: unknown,
	rawCwd?: unknown,
): Promise<string> {
	const parsed = parseWorkspaceReadArgs(rawPath, rawCwd);
	const candidate = normalizeWorkspacePathInput(parsed.path);
	if (isAbsolute(candidate)) {
		return readOnlyWorkspacePath(ctx, candidate);
	}
	if (parsed.cwd !== undefined) {
		const trustedCwd = await readOnlyWorkspacePath(ctx, parsed.cwd);
		const target = resolve(trustedCwd, candidate);
		return publicPath(ctx, await assertPathWithinRoots(target, [trustedCwd]));
	}
	const uniqueRoot = pickUniqueActiveWorkspaceRoot(ctx.workspaceRoots);
	if (uniqueRoot) {
		const trustedRoot = await readOnlyWorkspacePath(ctx, uniqueRoot);
		const target = resolve(trustedRoot, candidate);
		return publicPath(ctx, await assertPathWithinRoots(target, [trustedRoot]));
	}
	throw new NshHostError("INVALID_PATH", "Relative workspace path requires cwd or a unique workspace root");
}

export function buildUnifiedDiff(path: string, before: string, after: string): string {
	if (before === after) return "";
	const beforeLines = before.split("\n");
	const afterLines = after.split("\n");
	const header = [`--- a/${path}`, `+++ b/${path}`, `@@ -1,${beforeLines.length} +1,${afterLines.length} @@`];
	const body: string[] = [];
	const maxLen = Math.max(beforeLines.length, afterLines.length);
	for (let i = 0; i < maxLen; i += 1) {
		const prev = beforeLines[i];
		const next = afterLines[i];
		if (prev === next) {
			if (prev !== undefined) body.push(` ${prev}`);
		} else {
			if (prev !== undefined) body.push(`-${prev}`);
			if (next !== undefined) body.push(`+${next}`);
		}
	}
	return [...header, ...body].join("\n");
}

export function createWorkspaceHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"workspace.listFiles": async (rawCwd, rawSubPath) => {
			const cwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd : ctx.defaultCwd;
			const baseRoot = await readOnlyWorkspacePath(ctx, cwd);
			const target =
				typeof rawSubPath === "string" && rawSubPath.trim() ? resolve(baseRoot, rawSubPath) : baseRoot;
			const safeDir = await publicPath(ctx, await assertPathWithinRoots(target, [baseRoot]));
			const dirents = await readdir(safeDir, { withFileTypes: true });
			const entries: WorkspaceListEntry[] = [];
			for (const entry of dirents) {
				if (!entry.isFile() && !entry.isDirectory()) continue;
				if (entry.name === ".git" || entry.name === "node_modules") continue;
				const fullPath = join(safeDir, entry.name);
				const kind = entry.isDirectory() ? "dir" : "file";
				let size: number | undefined;
				if (kind === "file") {
					size = (await stat(fullPath)).size;
				}
				entries.push({
					path: (relative(baseRoot, fullPath) || entry.name).replaceAll("\\", "/"),
					absolutePath: fullPath,
					name: entry.name,
					kind,
					...(size !== undefined ? { size } : {}),
				});
			}
			return entries.sort((a, b) =>
				a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1,
			);
		},

		"workspace.searchFiles": async (rawCwd, rawQuery, rawLimit) =>
			searchWorkspaceFiles(ctx, rawCwd, rawQuery, rawLimit),

		"workspace.readFile": async (rawPath, rawCwd) => {
			const safePath = await resolveReadFilePath(ctx, rawPath, rawCwd);
			return readBounded(safePath);
		},

		"workspace.readImageThumbnail": async (rawInput, rawCwd) =>
			readWorkspaceImageThumbnail(ctx, rawInput, rawCwd),
		...createWorkspaceOsHandlers(ctx, resolveReadFilePath),

		"workspace.writeFile": async (rawPath, rawContent) => {
			if (typeof rawContent !== "string") {
				throw new NshHostError("INVALID_ARGS", "workspace.writeFile requires string content");
			}
			const safePath = await workspacePath(ctx, String(rawPath ?? ""));
			await mkdir(dirname(safePath), { recursive: true });
			await writeChecked(safePath, rawContent, ctx.workspaceRoots);
		},

		"workspace.diff": async (rawPath, rawNextContent): Promise<FileDiffPreview> => {
			if (typeof rawNextContent !== "string") {
				throw new NshHostError("INVALID_ARGS", "workspace.diff requires string nextContent");
			}
			const safePath = await workspacePath(ctx, String(rawPath ?? ""));
			const before = existsSync(safePath) ? await readBounded(safePath) : "";
			return {
				path: safePath,
				before,
				after: rawNextContent,
				unifiedDiff: buildUnifiedDiff(safePath, before, rawNextContent),
			};
		},
	};
}
