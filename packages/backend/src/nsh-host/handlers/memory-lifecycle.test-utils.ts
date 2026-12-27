import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryArchiveEntry } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { PiCoreCoreProfileItem, PiCoreLibrary, PiCoreLocation } from "../../extensions/pi-core-library";
import {
	assertNotSymlinkPath,
	hasLockedFrontmatter,
	isSafeMemoryEntryFile,
	MemoryFsError,
	sha256Hex,
	writePrivateTextFile,
} from "../../services/memory-fallback-fs";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";

const CORE_LINE_RE =
	/^-\s+\[id:(cp_[0-9a-f]{8})\]\s+\[locked:(true|false)\]\s+\[cat:([a-z0-9_-]{1,24})\]\s+\[src:([a-z_]+)\]\s+\[at:(\d{4}-\d{2}-\d{2})\]\s+(.+)$/u;

function locDir(agentDir: string, loc: PiCoreLocation): string {
	return loc.layer === "project" && loc.projectPath
		? join(loc.projectPath, ".pi", "pi-core", "memory")
		: (loc.globalDir ?? resolveGlobalMemoryDir({ agentDir }));
}

function readCoreItems(dir: string): PiCoreCoreProfileItem[] {
	assertNotSymlinkPath(dir, true);
	const filePath = join(dir, "core-profile.md");
	assertNotSymlinkPath(filePath, false);
	if (!existsSync(filePath)) return [];
	const items: PiCoreCoreProfileItem[] = [];
	for (const line of readFileSync(filePath, "utf8").split(/\r?\n/u)) {
		const m = CORE_LINE_RE.exec(line.trim());
		if (!m?.[1] || !m[3] || !m[4] || !m[5] || !m[6]) continue;
		items.push({
			id: m[1],
			locked: m[2] === "true",
			category: m[3],
			origin: m[4],
			updatedAt: m[5],
			text: m[6].trim(),
		});
	}
	return items;
}

function writeCoreItems(dir: string, maxItems: number, items: readonly PiCoreCoreProfileItem[]): void {
	const body = items
		.map(
			(i) =>
				`- [id:${i.id}] [locked:${i.locked}] [cat:${i.category}] [src:${i.origin}] [at:${i.updatedAt}] ${i.text}`,
		)
		.join("\n");
	writePrivateTextFile(
		join(dir, "core-profile.md"),
		`---\nv: 1\nkind: core-profile\nmaxItems: ${maxItems}\nupdatedAt: ${new Date().toISOString()}\n---\n${body ? `${body}\n` : ""}`,
	);
}

function mockUpsertCore(agentDir: string, loc: PiCoreLocation, input: Record<string, unknown>) {
	const dir = locDir(agentDir, loc);
	const max = loc.layer === "project" ? 10 : 30;
	const items = readCoreItems(dir);
	const idx = input.id ? items.findIndex((it) => it.id === input.id) : -1;
	const prev = idx >= 0 ? items[idx] : undefined;
	const item: PiCoreCoreProfileItem = {
		id: prev?.id ?? `cp_${randomBytes(4).toString("hex")}`,
		locked: typeof input.locked === "boolean" ? input.locked : (prev?.locked ?? false),
		category: String(input.category ?? "general"),
		origin: String(input.origin ?? prev?.origin ?? "user_manual"),
		updatedAt: new Date().toISOString().slice(0, 10),
		text: String(input.text ?? ""),
	};
	if (idx >= 0) items[idx] = item;
	else items.push(item);
	writeCoreItems(dir, max, items);
	return { item };
}

function mockDemoteCore(agentDir: string, loc: PiCoreLocation, id: string) {
	const dir = locDir(agentDir, loc);
	const items = readCoreItems(dir);
	const idx = items.findIndex((it) => it.id === id);
	const target = idx >= 0 ? items[idx] : undefined;
	if (!target) return null;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	let file = `user_demoted_${target.id}.md`;
	for (let n = 1; n <= 16; n += 1) {
		const candidate = n === 1 ? file : `user_demoted_${target.id}_${n}.md`;
		assertNotSymlinkPath(join(dir, candidate), false);
		if (!existsSync(join(dir, candidate))) {
			file = candidate;
			break;
		}
	}
	const lockedLine = target.locked ? "locked: true\n" : "";
	writeFileSync(
		join(dir, file),
		`---\nname: "Core profile (${target.category})"\ntype: user\norigin: ${target.origin}\n${lockedLine}---\n${target.text}\n`,
		{ encoding: "utf8", flag: "wx" },
	);
	items.splice(idx, 1);
	writeCoreItems(dir, loc.layer === "project" ? 10 : 30, items);
	return { item: target, file, archiveId: `arc_${randomUUID().slice(0, 8)}` };
}

function mockToggleCoreLock(agentDir: string, loc: PiCoreLocation, id: string, locked: boolean) {
	const dir = locDir(agentDir, loc);
	const items = readCoreItems(dir);
	const idx = items.findIndex((it) => it.id === id);
	if (idx < 0 || !items[idx]) {
		const err = new Error(`Core profile item not found: ${id}`) as Error & { code?: string };
		err.code = "ITEM_NOT_FOUND";
		throw err;
	}
	const updated = { ...items[idx], locked };
	items[idx] = updated;
	writeCoreItems(dir, loc.layer === "project" ? 10 : 30, items);
	return updated;
}

function mockToggleFileLock(agentDir: string, loc: PiCoreLocation, file: string, locked: boolean) {
	const dir = locDir(agentDir, loc);
	if (!isSafeMemoryEntryFile(file)) throw new MemoryFsError("INVALID_ARGS", `Unsupported: ${file}`);
	const full = join(dir, file);
	assertNotSymlinkPath(dir, true);
	assertNotSymlinkPath(full, false);
	if (!existsSync(full)) throw new MemoryFsError("NOT_FOUND", `Not found: ${file}`);
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(readFileSync(full, "utf8"));
	if (!m?.[1] || m[2] === undefined) throw new MemoryFsError("INVALID_ARGS", `Malformed: ${file}`);
	const lines = m[1].split(/\r?\n/u).filter((l) => !/^locked\s*:/u.test(l.trim()));
	if (locked) lines.push("locked: true");
	writePrivateTextFile(full, `---\n${lines.join("\n")}\n---\n${m[2]}`);
	return { file, locked };
}

function mockListArchive(dir: string, opts?: { readonly limit?: number }) {
	const filePath = join(dir, ".archive.jsonl");
	if (!existsSync(filePath)) return [];
	const rows: Omit<MemoryArchiveEntry, "layer" | "projectCwd">[] = [];
	for (const line of readFileSync(filePath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const parsed = JSON.parse(line) as Omit<MemoryArchiveEntry, "layer" | "projectCwd">;
		if (parsed.v === 1) rows.push(parsed);
	}
	return rows.slice(-(opts?.limit ?? 50));
}

function mockRestoreArchive(dir: string, archiveId: string) {
	const filePath = join(dir, ".archive.jsonl");
	if (!existsSync(filePath)) throw new MemoryFsError("NOT_FOUND", `Archive not found: ${archiveId}`);
	const rows = readFileSync(filePath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as { archiveId?: string; originalFile?: string; originalContent?: string });
	const found = rows.find((r) => r.archiveId === archiveId);
	if (!found?.originalFile || typeof found.originalContent !== "string")
		throw new MemoryFsError("NOT_FOUND", `Archive not found: ${archiveId}`);
	if (!isSafeMemoryEntryFile(found.originalFile))
		throw new MemoryFsError("INVALID_ARGS", `Unsafe archive file: ${found.originalFile}`);
	const target = join(dir, found.originalFile);
	if (existsSync(target)) {
		const live = readFileSync(target, "utf8");
		if (hasLockedFrontmatter(live) || sha256Hex(live) !== sha256Hex(found.originalContent))
			throw new MemoryFsError("CONFLICT", `Conflict restoring ${found.originalFile}`);
	} else {
		writePrivateTextFile(target, found.originalContent);
	}
	return { file: found.originalFile };
}

/** Disk-backed mock of `@gyoungwe/pi-core@1.7.2` lifecycle APIs for unit tests. */
export function createMockPiCoreLib(agentDir: string): Partial<PiCoreLibrary> {
	return {
		readCoreProfile: (loc) => ({ items: readCoreItems(locDir(agentDir, loc)) }),
		upsertCoreProfile: (loc, input) => mockUpsertCore(agentDir, loc, input),
		demoteCoreProfileItem: (loc, id) => mockDemoteCore(agentDir, loc, id),
		toggleCoreProfileLock: (loc, id, locked) => mockToggleCoreLock(agentDir, loc, id, locked),
		toggleMemoryLock: (loc, file, locked) => mockToggleFileLock(agentDir, loc, file, locked),
		listArchiveEntries: (dir, opts) => mockListArchive(dir, opts),
		restoreArchiveEntry: (dir, archiveId) => mockRestoreArchive(dir, archiveId),
	};
}
