import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isAbsoluteProjectPath } from "../project/project-path";
import { droneDir } from "../storage/drone-dir";
import { assertNotSymlinkPath, writePrivateTextFile } from "./memory-fallback-fs";
import type { MemorySyncDeltaKind, MemorySyncScope } from "./memory-sync-bus";

export const MEMORY_SYNC_JOURNAL_FILE = "memory-sync-journal.jsonl";
export const MEMORY_SYNC_JOURNAL_MAX_BYTES = 64 * 1024;
const MAX_SEEN_IDS = 512;

export interface MemorySyncJournalEntry {
	readonly v: 1;
	readonly entryId: string;
	readonly originId: string;
	readonly scope: MemorySyncScope;
	readonly projectCwd?: string;
	readonly kind: MemorySyncDeltaKind;
	readonly summary: string;
	readonly activityId?: string;
	readonly createdAt: string;
}

const VALID_SCOPES = new Set<MemorySyncScope>(["global", "project", "core_profile"]);
const VALID_KINDS = new Set<MemorySyncDeltaKind>(["add", "update", "undo", "tidy", "lock"]);

function parseJournalLine(line: string): MemorySyncJournalEntry | undefined {
	if (!line.trim()) return undefined;
	try {
		const raw = JSON.parse(line) as Record<string, unknown>;
		if (raw?.v !== 1) return undefined;
		const entryId = typeof raw.entryId === "string" && raw.entryId.trim() ? raw.entryId.trim() : "";
		const originId = typeof raw.originId === "string" && raw.originId.trim() ? raw.originId.trim() : "";
		const scope = raw.scope as MemorySyncScope;
		const kind = raw.kind as MemorySyncDeltaKind;
		const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
		const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : "";
		if (!entryId || !originId || !VALID_SCOPES.has(scope) || !VALID_KINDS.has(kind) || !summary) {
			return undefined;
		}
		const rawCwd = typeof raw.projectCwd === "string" ? raw.projectCwd.trim() : "";
		const projectCwd = rawCwd && isAbsoluteProjectPath(rawCwd) ? rawCwd : undefined;
		if (rawCwd && !projectCwd) return undefined;
		if (scope === "project" && !projectCwd) return undefined;
		const activityId =
			typeof raw.activityId === "string" && raw.activityId.trim() ? raw.activityId.trim() : undefined;
		return {
			v: 1,
			entryId,
			originId,
			scope,
			...(projectCwd ? { projectCwd } : {}),
			kind,
			summary,
			...(activityId ? { activityId } : {}),
			createdAt,
		};
	} catch {
		return undefined;
	}
}

/** Lightweight cross-process memory sync journal (`<= 64 KiB` ring, `0o600`, symlink-safe). */
export class MemorySyncJournal {
	readonly filePath: string;
	readonly originId = randomUUID();
	private readonly dirPath: string;
	private readonly seenIds = new Set<string>();
	private lastMtimeMs = -1;
	private lastSize = -1;
	private lastIno = -1;

	constructor(agentDir: string) {
		this.dirPath = droneDir(agentDir);
		this.filePath = join(this.dirPath, MEMORY_SYNC_JOURNAL_FILE);
		this.seedExistingEntries();
	}

	private recordSeen(entryId: string): void {
		this.seenIds.add(entryId);
		if (this.seenIds.size > MAX_SEEN_IDS) {
			const first = this.seenIds.values().next().value;
			if (first !== undefined) this.seenIds.delete(first);
		}
	}

	private readStat(): { readonly mtimeMs: number; readonly size: number; readonly ino: number } | null {
		const st = lstatSync(this.filePath, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile()) return null;
		return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
	}

	private updateStat(): void {
		const st = this.readStat();
		if (!st) return;
		this.lastMtimeMs = st.mtimeMs;
		this.lastSize = st.size;
		this.lastIno = st.ino;
	}

	private seedExistingEntries(): void {
		try {
			assertNotSymlinkPath(this.dirPath, true);
			const st = this.readStat();
			if (!st) return;
			const raw = readFileSync(this.filePath, "utf8");
			for (const line of raw.split("\n")) {
				const entry = parseJournalLine(line);
				if (entry) this.recordSeen(entry.entryId);
			}
			this.lastMtimeMs = st.mtimeMs;
			this.lastSize = st.size;
			this.lastIno = st.ino;
		} catch {
			// Best-effort initial cursor seed.
		}
	}

	append(input: Omit<MemorySyncJournalEntry, "v" | "entryId" | "originId">): void {
		try {
			assertNotSymlinkPath(this.dirPath, true);
			mkdirSync(this.dirPath, { recursive: true, mode: 0o700 });
			assertNotSymlinkPath(this.filePath, false);
			const entry: MemorySyncJournalEntry = {
				v: 1,
				entryId: randomUUID(),
				originId: this.originId,
				...input,
			};
			this.recordSeen(entry.entryId);
			const line = `${JSON.stringify(entry)}\n`;
			const st = this.readStat();
			const wasSynced = st
				? st.mtimeMs === this.lastMtimeMs && st.size === this.lastSize && st.ino === this.lastIno
				: this.lastSize === -1;
			if (st && st.size + Buffer.byteLength(line, "utf8") > MEMORY_SYNC_JOURNAL_MAX_BYTES) {
				const existing = readFileSync(this.filePath, "utf8")
					.split("\n")
					.filter((row) => row.trim().length > 0);
				const kept = existing.slice(-Math.max(1, Math.floor(existing.length / 2)));
				kept.push(line.trimEnd());
				writePrivateTextFile(this.filePath, `${kept.join("\n")}\n`);
			} else {
				appendFileSync(this.filePath, line, { encoding: "utf8", mode: 0o600 });
				if (process.platform !== "win32") chmodSync(this.filePath, 0o600);
			}
			if (wasSynced) this.updateStat();
		} catch {
			// Journal persistence must never break in-process memory sync.
		}
	}

	pollExternal(): MemorySyncJournalEntry[] {
		try {
			const st = this.readStat();
			if (!st) return [];
			if (st.mtimeMs === this.lastMtimeMs && st.size === this.lastSize && st.ino === this.lastIno) {
				return [];
			}
			assertNotSymlinkPath(this.dirPath, true);
			const raw = readFileSync(this.filePath, "utf8");
			const out: MemorySyncJournalEntry[] = [];
			for (const line of raw.split("\n")) {
				const entry = parseJournalLine(line);
				if (!entry || this.seenIds.has(entry.entryId)) continue;
				this.recordSeen(entry.entryId);
				if (entry.originId !== this.originId) out.push(entry);
			}
			this.lastMtimeMs = st.mtimeMs;
			this.lastSize = st.size;
			this.lastIno = st.ino;
			return out;
		} catch {
			return [];
		}
	}
}
