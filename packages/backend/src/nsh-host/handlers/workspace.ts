import { existsSync, lstatSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import {
	type FileDiffPreview,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type WorkspaceEntry,
} from "../types";

export async function writeChecked(path: string, content: string, roots: Iterable<string>) {
	if ((await assertPathWithinRoots(path, roots)) !== path)
		throw new NshHostError("INVALID_PATH", "Path changed");
	await atomicWriteFile(path, content, {
		mode: 0o600,
		beforeCommit: async () => {
			if ((await assertPathWithinRoots(path, roots)) !== path) throw new Error("Path changed before write");
		},
	});
	if ((await readFile(path, "utf8")) !== content) throw new Error("Write verification failed");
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
			const roots = ctx.workspaceRoots;
			const baseRoot = await assertPathWithinRoots(cwd, roots);
			const target =
				typeof rawSubPath === "string" && rawSubPath.trim() ? resolve(baseRoot, rawSubPath) : baseRoot;
			const safeDir = await assertPathWithinRoots(target, [baseRoot]);
			const dirents = await readdir(safeDir, { withFileTypes: true });
			const entries: WorkspaceEntry[] = [];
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
					path: relative(baseRoot, fullPath) || entry.name,
					name: entry.name,
					kind,
					...(size !== undefined ? { size } : {}),
				});
			}
			return entries.sort((a, b) =>
				a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1,
			);
		},

		"workspace.readFile": async (rawPath) => {
			const safePath = await assertPathWithinRoots(String(rawPath ?? ""), ctx.workspaceRoots);
			return readBounded(safePath);
		},

		"workspace.writeFile": async (rawPath, rawContent) => {
			if (typeof rawContent !== "string") {
				throw new NshHostError("INVALID_ARGS", "workspace.writeFile requires string content");
			}
			const safePath = await assertPathWithinRoots(String(rawPath ?? ""), ctx.workspaceRoots);
			await mkdir(dirname(safePath), { recursive: true });
			await writeChecked(safePath, rawContent, ctx.workspaceRoots);
		},

		"workspace.diff": async (rawPath, rawNextContent): Promise<FileDiffPreview> => {
			if (typeof rawNextContent !== "string") {
				throw new NshHostError("INVALID_ARGS", "workspace.diff requires string nextContent");
			}
			const safePath = await assertPathWithinRoots(String(rawPath ?? ""), ctx.workspaceRoots);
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
