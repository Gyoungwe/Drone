import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { BoundedTtlMap } from "../storage/bounded-ttl-map";

/** 遍历排除项（重型依赖/构建产物/版本控制目录） */
const EXCLUDED_DIRS = new Set([
	"node_modules",
	".git",
	".svn",
	".hg",
	"dist",
	"build",
	"out",
	".next",
	".nuxt",
	".turbo",
	".cache",
	"coverage",
	".idea",
	".vscode",
	"target",
	"vendor",
	"__pycache__",
	".venv",
	"venv",
	".gradle",
]);

/** 大项目截断上限（超出部分不进入 @ 搜索） */
const MAX_ENTRIES = 5000;
const CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 128;

const cache = new BoundedTtlMap<string, string[]>({
	maxEntries: MAX_CACHE_ENTRIES,
	ttlMs: CACHE_TTL_MS,
});

export function clearProjectFilesCache(): void {
	cache.clear();
}

export function getProjectFilesCacheSize(): number {
	return cache.size;
}

/**
 * 递归列出项目相对路径（目录带尾 "/" 供 @ 菜单继续钻取）。
 * 按 cwd 做有界 LRU + TTL 缓存；符号链接不跟随（防环）；无权限目录跳过。
 */
export async function walkProjectFiles(cwd: string): Promise<string[]> {
	const root = resolve(cwd);
	const hit = cache.get(root);
	if (hit) return hit;

	const out: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		if (out.length >= MAX_ENTRIES) return;
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (out.length >= MAX_ENTRIES) return;
			const full = join(dir, entry.name);
			const rel = relative(root, full).split(sep).join("/");
			if (entry.isDirectory()) {
				if (EXCLUDED_DIRS.has(entry.name)) continue;
				out.push(`${rel}/`);
				await walk(full);
			} else if (entry.isFile()) {
				out.push(rel);
			}
		}
	};
	await walk(root);
	cache.set(root, out);
	return out;
}
