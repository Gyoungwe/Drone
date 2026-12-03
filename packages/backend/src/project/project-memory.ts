import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_ERROR_CODES } from "@drone/shared";
import { canModify, isClaim, type MemoryActor, type MemoryClaim } from "../memory/author";
import { trashMemoryFile, writeMemoryFileSafely } from "../memory/file-safety";

/**
 * 项目记忆（P12）：`<cwd>/.pi/memory/` 下一条记忆一个带类型的 Markdown 文件，`MEMORY.md` 是索引。
 * 系统提示只注入索引（每行一条：标题 + 一句话），正文按需用 read 读取，保持提示词精简。
 * 全局层（T661）用同样的格式与索引写法，目录在程序数据目录下（见 MemoryStore.globalDir）。
 */
export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface MemoryEntry {
	name: string;
	description: string;
	type: MemoryType;
	body: string;
	/** 作者（`bot:<id>` / `user` / `system`）；没有 = 早期记录。文件头键 `author:`。 */
	author?: string;
	/** 事实 / 判断；没有 = 早期记录。文件头键 `claim:`（`type:` 已表示 user/feedback/project/reference）。 */
	claim?: MemoryClaim;
}

export type MemoryFile = MemoryEntry & { file: string };

export const MEMORY_INDEX = "MEMORY.md";
/** 提示词里的项目索引行数上限（T661：项目 150 + 全局 50，总量与原来的 200 行相同）。 */
export const MAX_INDEX_LINES = 150;
export const MAX_GLOBAL_INDEX_LINES = 50;

export function memoryDir(cwd: string): string {
	return join(cwd, ".pi", "memory");
}

export function memorySlug(name: string): string {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	return slug || "memory";
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** 序列化：作者与类型只在有值时写（早期记录重写后与原来逐字节相同）。 */
export function serializeMemory(entry: MemoryEntry): string {
	const extra = [
		...(entry.author ? [`author: ${oneLine(entry.author)}`] : []),
		...(entry.claim ? [`claim: ${entry.claim}`] : []),
	].map((line) => `${line}\n`);
	return `---\nname: ${oneLine(entry.name)}\ndescription: ${oneLine(entry.description)}\ntype: ${entry.type}\n${extra.join("")}---\n\n${entry.body.trim()}\n`;
}

export function parseMemory(text: string): MemoryEntry | null {
	const m = text.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
	if (!m) return null;
	const fields: Record<string, string> = {};
	for (const line of (m[1] ?? "").split("\n")) {
		const i = line.indexOf(":");
		if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim();
	}
	const type = fields.type as MemoryType;
	if (!fields.name || !MEMORY_TYPES.includes(type)) return null;
	return {
		name: fields.name,
		description: fields.description ?? "",
		type,
		body: (m[2] ?? "").trim(),
		...(fields.author ? { author: fields.author } : {}),
		...(isClaim(fields.claim) ? { claim: fields.claim } : {}),
	};
}

function provenance(e: MemoryEntry): string {
	const parts = [e.author, e.claim].filter(Boolean);
	return parts.length ? ` [${parts.join(", ")}]` : "";
}

export function renderMemoryIndex(entries: MemoryFile[]): string {
	const lines = entries
		.slice()
		.sort(
			(a, b) => MEMORY_TYPES.indexOf(a.type) - MEMORY_TYPES.indexOf(b.type) || a.name.localeCompare(b.name),
		)
		.map((e) => `- [${e.name}](${e.file}) — ${e.type}: ${e.description}${provenance(e)}`);
	return `# Memory index\n\n${lines.join("\n")}\n`;
}

function atomicWrite(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, path);
}

const isEntryFile = (file: string) => /^[^\\/]+\.md$/.test(file) && file !== MEMORY_INDEX;

/** 一个记忆目录里的条目，带原文（算摘要用）。 */
export function listMemoryDir(dir: string): Array<MemoryFile & { text: string }> {
	let files: string[];
	try {
		files = readdirSync(dir).filter(isEntryFile);
	} catch {
		return [];
	}
	const out: Array<MemoryFile & { text: string }> = [];
	for (const file of files) {
		const text = readFileSync(join(dir, file), "utf8");
		const entry = parseMemory(text);
		if (entry) out.push({ ...entry, file, text });
	}
	return out;
}

export function listMemories(cwd: string): MemoryFile[] {
	return listMemoryDir(memoryDir(cwd)).map(({ text: _text, ...entry }) => entry);
}

/** 读一条条目的原文；文件名不合格或不存在返回 undefined。 */
export function readMemoryFile(dir: string, file: string): string | undefined {
	if (!isEntryFile(file) || !existsSync(join(dir, file))) return undefined;
	return readFileSync(join(dir, file), "utf8");
}

export function rebuildMemoryIndex(dir: string): void {
	atomicWrite(join(dir, MEMORY_INDEX), renderMemoryIndex(listMemoryDir(dir)));
}

/** 已有的同名条目能否被这次写入覆盖（缺省：按文件头作者判断）。 */
export type OverwriteCheck = (existing: MemoryFile & { text: string }) => boolean;

/**
 * 写一条条目并重建索引（存储层，T661）：同名文件只有在 `canOverwrite` 同意时才覆盖；
 * 否则另起 `<type>_<slug>-2.md`、`-3`… 不冲突的文件名，绝不动别人的文件。
 */
export function writeMemoryEntry(
	dir: string,
	entry: MemoryEntry,
	canOverwrite: OverwriteCheck,
): { file: string; renamed: boolean; before?: string; after: string } {
	mkdirSync(dir, { recursive: true });
	const base = `${entry.type}_${memorySlug(entry.name)}`;
	const existing = new Map(listMemoryDir(dir).map((item) => [item.file, item]));
	let file = `${base}.md`;
	for (let n = 2; ; n++) {
		const current = existing.get(file);
		const taken = current ? !canOverwrite(current) : existsSync(join(dir, file));
		if (!taken) break;
		file = `${base}-${n}.md`;
	}
	const after = serializeMemory(entry);
	const before = existing.get(file)?.text;
	writeMemoryFileSafely(dir, file, after);
	rebuildMemoryIndex(dir);
	return { file, renamed: file !== `${base}.md`, ...(before !== undefined ? { before } : {}), after };
}

/** 把一条条目的原文放回去（撤销用）；text 为 null 表示删掉它。 */
export function restoreMemoryFile(dir: string, file: string, text: string | null): void {
	if (!isEntryFile(file)) throw new Error(`invalid memory file name: ${file}`);
	mkdirSync(dir, { recursive: true });
	if (text === null) {
		if (existsSync(join(dir, file))) trashMemoryFile(dir, file);
	} else writeMemoryFileSafely(dir, file, text);
	rebuildMemoryIndex(dir);
}

/**
 * 兼容入口（`plugin-api` 的 CoreHostPort.writeMemory 同形）：没有会话身份，按「早期记录」落盘（不写作者），
 * 只覆盖同样没有作者的同名条目；有作者的同名条目不动，另起文件名。返回文件名。
 */
export function writeMemory(cwd: string, entry: MemoryEntry): string {
	return writeMemoryEntry(memoryDir(cwd), entry, (existing) => canModify(null, existing.author ?? null)).file;
}

/** 注入系统提示的段落：只有索引，超过 MAX_INDEX_LINES 行截断。没有记忆返回空数组。 */
export function memoryIndexPrompt(cwd: string): string[] {
	let index: string;
	try {
		index = readFileSync(join(memoryDir(cwd), MEMORY_INDEX), "utf8");
	} catch {
		return [];
	}
	const lines = index.split(/\r?\n/).filter((l) => l.startsWith("- "));
	if (!lines.length) return [];
	const shown = lines.slice(0, MAX_INDEX_LINES);
	return [
		`项目记忆索引（.pi/memory/MEMORY.md，正文按需用 read 读取 .pi/memory/<文件>）：\n${shown.join("\n")}${lines.length > shown.length ? `\n…另有 ${lines.length - shown.length} 条` : ""}`,
	];
}

/**
 * 删除一条条目并重建索引（存储层）：文件名必须是能列出的条目；操作者不是作者（用户除外）就拒绝。
 * 返回删掉的原文，没有这条返回 undefined。
 */
export function removeMemoryEntry(
	dir: string,
	file: string,
	actor: MemoryActor,
	canRemove: OverwriteCheck = (existing) => canModify(actor, existing.author ?? null),
): string | undefined {
	if (!isEntryFile(file)) return undefined;
	const existing = listMemoryDir(dir).find((e) => e.file === file);
	if (!existing) return undefined;
	if (!canRemove(existing))
		throw new Error(
			`${MEMORY_ERROR_CODES.notYours}: ${file} belongs to ${existing.author ?? "an early record"}; only its author or the user can remove it.`,
		);
	trashMemoryFile(dir, file);
	rebuildMemoryIndex(dir);
	return existing.text;
}

/** H2：撤销一条记忆（兼容入口，没有会话身份：只能删同样没有作者的早期记录）。返回是否删除。 */
export function forgetMemory(cwd: string, file: string): boolean {
	return removeMemoryEntry(memoryDir(cwd), file, null) !== undefined;
}
