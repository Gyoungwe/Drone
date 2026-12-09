import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { cp, lstat, readFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PROJECT_AGENTS_MAX_BYTES } from "@drone/shared";
import { atomicWriteFileSync } from "../atomic-write";
import { writeMemoryFileSafely } from "../memory/file-safety";
import { memoryDir, parseMemory, rebuildMemoryIndex } from "../memory/project-memory";
import { PROJECT_AGENTS_FILE, type ProjectAgentsService } from "./project-agents";
import { assertProjectSpaceContained, PROJECT_SPACE_FILE, parseProjectSpaceFile } from "./project-space";

const MEMORY_INDEX = "MEMORY.md";
const IGNORED_TOP_ENTRIES = new Set([".pi", PROJECT_AGENTS_FILE]);

const codeOf = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;
const isEnoent = (error: unknown): boolean => codeOf(error) === "ENOENT";

/** 校验 .pi、.pi/project-space.json、AGENTS.md 与 .pi/memory 均非符号链接且位于目录内。 */
export function assertMigrationPathsSafe(root: string): void {
	assertProjectSpaceContained(root);
	const agentsPath = join(root, PROJECT_AGENTS_FILE);
	try {
		const st = lstatSync(agentsPath);
		if (st.isSymbolicLink()) throw new Error(`拒绝经符号链接迁移 AGENTS.md：${agentsPath}`);
		if (!st.isFile()) throw new Error(`AGENTS.md 不是普通文件：${agentsPath}`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const memDir = memoryDir(root);
	try {
		const st = lstatSync(memDir);
		if (st.isSymbolicLink()) throw new Error(`拒绝经符号链接迁移项目记忆目录：${memDir}`);
		if (!st.isDirectory()) throw new Error(`项目记忆路径不是文件夹：${memDir}`);
		if (realpathSync(memDir) !== memDir) throw new Error(`拒绝经符号链接迁移项目记忆目录：${memDir}`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const indexPath = join(memDir, MEMORY_INDEX);
	try {
		const st = lstatSync(indexPath);
		if (st.isSymbolicLink()) throw new Error(`拒绝经符号链接迁移项目记忆索引：${indexPath}`);
		if (!st.isFile()) throw new Error(`项目记忆索引不是普通文件：${indexPath}`);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

export function readSourceMemoryFiles(sourceRoot: string): Array<{ file: string; text: string }> {
	const dir = memoryDir(sourceRoot);
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const out: Array<{ file: string; text: string }> = [];
	for (const file of entries.sort()) {
		if (!/^[^\\/]+\.md$/.test(file) || file === MEMORY_INDEX) continue;
		const full = join(dir, file);
		const st = lstatSync(full);
		if (st.isSymbolicLink() || !st.isFile()) continue;
		const text = readFileSync(full, "utf8");
		if (parseMemory(text)) out.push({ file, text });
	}
	return out;
}

export function scanMovableEntries(
	sourceRoot: string,
	targetRoot: string,
): { entries: string[]; collisions: string[] } {
	const entries = readdirSync(sourceRoot)
		.filter((name) => !IGNORED_TOP_ENTRIES.has(name))
		.sort();
	const targetNames = new Set(readdirSync(targetRoot));
	const collisions = entries.filter((name) => targetNames.has(name) || existsSync(join(targetRoot, name)));
	return { entries, collisions };
}

export async function migrateMetaFile(
	sourceRoot: string,
	targetRoot: string,
): Promise<{ migratedMeta: boolean; skippedMetaConflict: boolean }> {
	const srcPath = join(sourceRoot, ".pi", PROJECT_SPACE_FILE);
	if (!existsSync(srcPath)) return { migratedMeta: false, skippedMetaConflict: false };
	const dstPath = join(targetRoot, ".pi", PROJECT_SPACE_FILE);
	if (existsSync(dstPath)) return { migratedMeta: false, skippedMetaConflict: true };
	const parsed = parseProjectSpaceFile(srcPath, await readFile(srcPath, "utf8"));
	assertProjectSpaceContained(targetRoot);
	atomicWriteFileSync(dstPath, `${JSON.stringify(parsed, null, 2)}\n`);
	const back = parseProjectSpaceFile(dstPath, await readFile(dstPath, "utf8"));
	if (!isDeepStrictEqual(back, parsed)) throw new Error(`课题元数据迁移回读不一致：${dstPath}`);
	return { migratedMeta: true, skippedMetaConflict: false };
}

export async function migrateAgentsFile(
	sourceRoot: string,
	targetRoot: string,
	agents: Pick<ProjectAgentsService, "write">,
): Promise<{ migratedAgents: boolean; skippedAgentsConflict: boolean }> {
	const srcPath = join(sourceRoot, PROJECT_AGENTS_FILE);
	if (!existsSync(srcPath)) return { migratedAgents: false, skippedAgentsConflict: false };
	const dstPath = join(targetRoot, PROJECT_AGENTS_FILE);
	if (existsSync(dstPath)) return { migratedAgents: false, skippedAgentsConflict: true };
	const st = lstatSync(srcPath);
	if (st.isSymbolicLink() || !st.isFile()) throw new Error(`拒绝迁移非普通文件 AGENTS.md：${srcPath}`);
	if (st.size > PROJECT_AGENTS_MAX_BYTES)
		throw new Error(`源 AGENTS.md 超过 ${PROJECT_AGENTS_MAX_BYTES / 1024} KB 上限`);
	const text = await readFile(srcPath, "utf8");
	if (Buffer.byteLength(text, "utf8") > PROJECT_AGENTS_MAX_BYTES)
		throw new Error(`源 AGENTS.md 超过 ${PROJECT_AGENTS_MAX_BYTES / 1024} KB 上限`);
	await agents.write(targetRoot, text);
	return { migratedAgents: true, skippedAgentsConflict: false };
}

function pickNonCollidingMemoryName(targetMemDir: string, file: string): string {
	if (!existsSync(join(targetMemDir, file))) return file;
	const stem = file.replace(/\.md$/u, "");
	for (let n = 2; ; n++) {
		const candidate = `${stem}-migrated-${n}.md`;
		if (!existsSync(join(targetMemDir, candidate))) return candidate;
	}
}

export function migrateMemoryFiles(sourceRoot: string, targetRoot: string): number {
	const files = readSourceMemoryFiles(sourceRoot);
	if (files.length === 0) return 0;
	const targetMemDir = memoryDir(targetRoot);
	mkdirSync(targetMemDir, { recursive: true });
	for (const item of files) {
		const targetFile = pickNonCollidingMemoryName(targetMemDir, item.file);
		writeMemoryFileSafely(targetMemDir, targetFile, item.text);
	}
	rebuildMemoryIndex(targetMemDir);
	const indexPath = join(targetMemDir, MEMORY_INDEX);
	if (!existsSync(indexPath)) throw new Error(`项目记忆索引回读失败：${indexPath}`);
	return files.length;
}

function checkMovablePathContained(sourceRoot: string, full: string, displayPath: string): void {
	const st = lstatSync(full);
	if (st.isSymbolicLink()) {
		let real: string;
		try {
			real = realpathSync(full);
		} catch {
			throw new Error(`拒绝移动悬空符号链接：${displayPath}`);
		}
		const rel = relative(sourceRoot, real);
		if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			throw new Error(`拒绝移动指向项目目录外的符号链接：${displayPath}`);
		}
		return;
	}
	if (!st.isDirectory()) return;
	for (const child of readdirSync(full)) {
		checkMovablePathContained(sourceRoot, join(full, child), join(displayPath, child));
	}
}

export function assertMovableSymlinksContained(sourceRoot: string, entries: readonly string[]): void {
	for (const name of entries) {
		checkMovablePathContained(sourceRoot, join(sourceRoot, name), name);
	}
}

async function assertTargetAbsent(dst: string, name: string): Promise<void> {
	try {
		await lstat(dst);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	throw new Error(`目标目录已存在同名文件，拒绝覆盖：${name}`);
}

export async function moveTopLevelEntries(
	sourceRoot: string,
	targetRoot: string,
	entries: readonly string[],
): Promise<number> {
	assertMovableSymlinksContained(sourceRoot, entries);
	let moved = 0;
	for (const name of entries) {
		const src = join(sourceRoot, name);
		const dst = join(targetRoot, name);
		await assertTargetAbsent(dst, name);
		try {
			await rename(src, dst);
		} catch (error) {
			if (codeOf(error) !== "EXDEV") throw error;
			await cp(src, dst, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
			await lstat(dst);
			await rm(src, { recursive: true, force: true });
		}
		moved += 1;
	}
	return moved;
}
