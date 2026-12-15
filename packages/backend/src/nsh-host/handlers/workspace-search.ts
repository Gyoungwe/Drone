import { lstatSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { type NshHostContext, NshHostError, type WorkspaceSearchFileEntry } from "../types";
import { readOnlyWorkspacePath, resolveCanonicalPath } from "./workspace";

const MAX_DEPTH = 4;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 30;
const MAX_SCAN_ENTRIES = 2_000;

const IGNORED_DIRS = new Set(".git node_modules .venv __pycache__ dist build target .next .nsh".split(" "));

const IGNORED_EXTS = [
	".png .jpg .jpeg .gif .webp .ico .bmp .pdf .zip .tar .gz .tgz .7z .rar .bz2 .xz .dmg",
	".exe .dll .so .dylib .wasm .bin .bam .cram .fastq.gz .fq.gz .mp3 .mp4 .mov .avi .mkv",
	".woff .woff2 .ttf .otf .pyc .class .node",
].flatMap((row) => row.split(" "));

const SENSITIVE_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".kube"];

interface SearchCandidate {
	readonly entry: WorkspaceSearchFileEntry;
	readonly nameHit: boolean;
}

function foldSearchPath(p: string): string {
	return process.platform === "darwin" || process.platform === "win32" ? p.normalize("NFC").toLowerCase() : p;
}

function isWithinFoldedRoot(candidate: string, root: string): boolean {
	if (candidate === root) return true;
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate.startsWith(prefix);
}

function getSensitiveRoots(): string[] {
	const rawHome = homedir();
	let realHome = rawHome;
	try {
		realHome = realpathSync.native(rawHome);
	} catch {
		realHome = rawHome;
	}
	return SENSITIVE_HOME_DIRS.map((dir) => foldSearchPath(join(realHome, dir)));
}

function isBlockedPath(absPath: string, blockedRoots: readonly string[]): boolean {
	const folded = foldSearchPath(absPath);
	return blockedRoots.some((root) => isWithinFoldedRoot(folded, root));
}

function isIgnoredDirName(name: string): boolean {
	return IGNORED_DIRS.has(foldSearchPath(name));
}

function isInsideGitMetadata(absPath: string): boolean {
	return foldSearchPath(absPath)
		.split(/[\\/]+/u)
		.some((seg) => seg === ".git");
}

function clampLimit(rawLimit: unknown): number {
	if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(rawLimit)));
}

function isIgnoredFile(name: string): boolean {
	const lower = name.toLowerCase();
	return IGNORED_EXTS.some((ext) => lower.endsWith(ext));
}

function rankCandidates(
	candidates: SearchCandidate[],
	query: string,
	limit: number,
): WorkspaceSearchFileEntry[] {
	if (!query) {
		candidates.sort((a, b) => a.entry.path.localeCompare(b.entry.path));
	} else {
		candidates.sort((a, b) => {
			if (a.nameHit !== b.nameHit) return a.nameHit ? -1 : 1;
			if (a.entry.path.length !== b.entry.path.length) return a.entry.path.length - b.entry.path.length;
			return a.entry.path.localeCompare(b.entry.path);
		});
	}
	return candidates.slice(0, limit).map((item) => item.entry);
}

async function collectSearchCandidates(
	baseRoot: string,
	blockedRoots: readonly string[],
	query: string,
): Promise<SearchCandidate[]> {
	const candidates: SearchCandidate[] = [];
	const queue: Array<{ dir: string; depth: number }> = [{ dir: baseRoot, depth: 0 }];
	let scanned = 0;

	while (queue.length > 0 && scanned < MAX_SCAN_ENTRIES) {
		const current = queue.shift();
		if (!current) break;
		const names = await readdir(current.dir).catch(() => [] as string[]);
		for (const name of names) {
			if (scanned >= MAX_SCAN_ENTRIES) break;
			scanned += 1;
			const fullPath = join(current.dir, name);
			const info = lstatSync(fullPath, { throwIfNoEntry: false });
			if (!info || info.isSymbolicLink() || isBlockedPath(fullPath, blockedRoots)) continue;
			if (info.isDirectory()) {
				if (!isIgnoredDirName(name) && current.depth < MAX_DEPTH) {
					queue.push({ dir: fullPath, depth: current.depth + 1 });
				}
				continue;
			}
			if (!info.isFile() || isIgnoredFile(name)) continue;
			const relPath = relative(baseRoot, fullPath).replaceAll("\\", "/");
			if (query && !relPath.toLowerCase().includes(query)) continue;
			candidates.push({
				entry: { path: relPath, name, size: info.size },
				nameHit: query ? name.toLowerCase().includes(query) : false,
			});
		}
	}
	return candidates;
}

export async function searchWorkspaceFiles(
	ctx: NshHostContext,
	rawCwd: unknown,
	rawQuery: unknown,
	rawLimit?: unknown,
): Promise<WorkspaceSearchFileEntry[]> {
	const cwd = typeof rawCwd === "string" && rawCwd.trim() ? rawCwd : ctx.defaultCwd;
	const baseRoot = await readOnlyWorkspacePath(ctx, cwd);
	const sensitiveRoots = getSensitiveRoots();
	if (isBlockedPath(baseRoot, sensitiveRoots) || isInsideGitMetadata(baseRoot)) {
		throw new NshHostError("PRIVATE_PATH", "Sensitive directory is private");
	}
	const agentRoot = foldSearchPath(await resolveCanonicalPath(ctx.agentDir));
	const query = typeof rawQuery === "string" ? rawQuery.trim().toLowerCase() : "";
	const candidates = await collectSearchCandidates(baseRoot, [...sensitiveRoots, agentRoot], query);
	return rankCandidates(candidates, query, clampLimit(rawLimit));
}
