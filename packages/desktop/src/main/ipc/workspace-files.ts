import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type ListWorkspaceDirInput,
	WORKSPACE_DIR_MAX_ENTRIES,
	type WorkspaceDirEntry,
	type WorkspaceDirListing,
	WorkspaceFilesContract,
} from "@drone/shared";
import { isInsideRoot } from "../path-containment";
import { bindContract } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const DEFAULT_IGNORED_NAMES = new Set([
	"node_modules",
	".git",
	"__pycache__",
	".venv",
	"venv",
	".DS_Store",
	"Thumbs.db",
	"dist",
	".turbo",
	".next",
]);

const ALWAYS_IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db"]);

const IMAGE_EXTENSIONS = new Set(["PNG", "JPG", "JPEG", "GIF", "WEBP", "SVG", "TIF", "TIFF", "BMP"]);

interface DirCandidate {
	readonly name: string;
	readonly entryPath: string;
	readonly kind: "dir" | "file";
	readonly size?: number;
	readonly mtimeMs?: number;
}

function shouldSkipName(name: string, showHidden: boolean): boolean {
	if (ALWAYS_IGNORED_NAMES.has(name)) return true;
	if (showHidden) return false;
	return name.startsWith(".") || DEFAULT_IGNORED_NAMES.has(name);
}

function compareCandidates(a: DirCandidate, b: DirCandidate): number {
	if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
	return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
}

function normalizeRelPath(realRoot: string, entryPath: string): string {
	return relative(realRoot, entryPath).split(sep).join("/");
}

function parseExt(name: string): string | undefined {
	const raw = extname(name);
	if (!raw || raw.length <= 1) return undefined;
	return raw.slice(1).toUpperCase();
}

async function resolveSafeTargetDir(
	cwd: string,
	subPath?: string,
): Promise<{ realRoot: string; realTarget: string }> {
	const trimmedCwd = cwd.trim();
	if (!trimmedCwd || trimmedCwd.includes("\0") || !isAbsolute(trimmedCwd)) {
		throw new Error("Workspace cwd must be a valid absolute path");
	}
	const realRoot = await realpath(trimmedCwd);
	const rootInfo = await stat(realRoot);
	if (!rootInfo.isDirectory()) throw new Error("Workspace cwd is not a directory");

	const trimmedSub = subPath?.trim() ?? "";
	if (!trimmedSub) return { realRoot, realTarget: realRoot };
	if (
		trimmedSub.includes("\0") ||
		isAbsolute(trimmedSub) ||
		/^[a-zA-Z]:/.test(trimmedSub) ||
		trimmedSub.startsWith("\\")
	) {
		throw new Error("Workspace subPath must be a relative path inside cwd");
	}
	const candidate = resolve(realRoot, trimmedSub);
	if (!isInsideRoot(realRoot, candidate)) {
		throw new Error("Workspace subPath escapes workspace root");
	}
	const realTarget = await realpath(candidate);
	if (!isInsideRoot(realRoot, realTarget)) {
		throw new Error("Workspace subPath resolves outside workspace root");
	}
	const targetInfo = await stat(realTarget);
	if (!targetInfo.isDirectory()) throw new Error("Workspace subPath is not a directory");
	return { realRoot, realTarget };
}

async function classifyDirent(
	dirent: Dirent<string>,
	realRoot: string,
	realTarget: string,
	showHidden: boolean,
): Promise<DirCandidate | null> {
	if (shouldSkipName(dirent.name, showHidden)) return null;
	const entryPath = join(realTarget, dirent.name);
	if (dirent.isSymbolicLink()) {
		try {
			const realEntry = await realpath(entryPath);
			if (!isInsideRoot(realRoot, realEntry)) return null;
			const info = await stat(realEntry);
			if (info.isDirectory()) {
				// Prevent self/ancestor symlink cycles inside workspace (e.g. sub/loop -> root).
				if (isInsideRoot(realEntry, realTarget)) return null;
				return { name: dirent.name, entryPath, kind: "dir" };
			}
			if (info.isFile()) {
				return { name: dirent.name, entryPath, kind: "file", size: info.size, mtimeMs: info.mtimeMs };
			}
			return null;
		} catch {
			return null;
		}
	}
	if (dirent.isDirectory()) return { name: dirent.name, entryPath, kind: "dir" };
	if (dirent.isFile()) return { name: dirent.name, entryPath, kind: "file" };
	return null;
}

async function toEntry(realRoot: string, candidate: DirCandidate): Promise<WorkspaceDirEntry | null> {
	const relativePath = normalizeRelPath(realRoot, candidate.entryPath);
	if (!relativePath) return null;
	if (candidate.kind === "dir") {
		return {
			name: candidate.name,
			path: candidate.entryPath,
			relativePath,
			kind: "dir",
		};
	}
	let size = candidate.size;
	let mtimeMs = candidate.mtimeMs;
	if (size === undefined || mtimeMs === undefined) {
		try {
			const info = await stat(candidate.entryPath);
			size = info.size;
			mtimeMs = info.mtimeMs;
		} catch {
			return null;
		}
	}
	const ext = parseExt(candidate.name);
	return {
		name: candidate.name,
		path: candidate.entryPath,
		relativePath,
		kind: "file",
		...(ext ? { ext, isImage: IMAGE_EXTENSIONS.has(ext) } : { isImage: false }),
		size,
		mtimeMs,
	};
}

/** 安全只读列出工作目录单层内容：严防路径穿越与越界软链，不递归全扫，上限 200 条。 */
export async function listWorkspaceDir(
	input: ListWorkspaceDirInput,
	maxEntries = WORKSPACE_DIR_MAX_ENTRIES,
): Promise<WorkspaceDirListing> {
	const { realRoot, realTarget } = await resolveSafeTargetDir(input.cwd, input.subPath);
	const showHidden = Boolean(input.showHidden);
	const dirents = await readdir(realTarget, { withFileTypes: true, encoding: "utf8" });
	const classified = await Promise.all(
		dirents.map((dirent) => classifyDirent(dirent, realRoot, realTarget, showHidden)),
	);
	const candidates = classified.filter((item): item is DirCandidate => item !== null);
	candidates.sort(compareCandidates);

	const totalCount = candidates.length;
	const truncated = totalCount > maxEntries;
	const sliced = candidates.slice(0, maxEntries);
	const resolvedEntries = await Promise.all(sliced.map((candidate) => toEntry(realRoot, candidate)));
	const entries = resolvedEntries.filter((entry): entry is WorkspaceDirEntry => entry !== null);

	return {
		root: realRoot,
		dir: realTarget,
		entries,
		truncated,
		totalCount,
	};
}

export function registerWorkspaceFilesIpc(): void {
	bindContract(
		WorkspaceFilesContract,
		{
			listWorkspaceDir: (input) => listWorkspaceDir(input),
		},
		{
			beforeInvoke: (event, _contract, method) => assertMainFrame(event, "WorkspaceFiles", method),
		},
	);
}
