import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createLogger } from "../log";
import { getAgentDir } from "../session-engine/engine";

const log = createLogger("session-archive");

export interface SessionArchiveGuardState {
	readonly streaming: boolean;
	readonly compacting: boolean;
	readonly queuedCount: number;
	readonly pendingApprovalCount: number;
	readonly pendingAskCount: number;
}

export interface SessionArchiveDeps {
	/** Optional agentDir override for tests; defaults to Pi's shared agentDir. */
	agentDir?: string;
	/** Inspect live state of a session before archiving (fail-closed when active/queued/pending). */
	getGuardState?: (sessionId: string) => SessionArchiveGuardState;
}

interface ArchivedFilePayload {
	version: 1;
	archivedIds: string[];
}

export const ARCHIVE_ERROR_RUNNING = "会话正在运行中，请先停止后再归档";
export const ARCHIVE_ERROR_QUEUED = "会话有排队待发消息，请先处理后再归档";
export const ARCHIVE_ERROR_PENDING = "会话有待确认操作，请先处理后再归档";

/** Resolve `<agentDir>/drone/archived-sessions.json` — strictly inside Drone private subdir, never `~/.pi/agent/sessions/`. */
export function resolveArchiveFilePath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "drone", "archived-sessions.json");
}

function readArchivedIds(filePath: string): Set<string> {
	if (!existsSync(filePath)) return new Set();
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as Partial<ArchivedFilePayload> | unknown;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			!Array.isArray((parsed as ArchivedFilePayload).archivedIds)
		) {
			log.warn("corrupted archived-sessions.json; falling back to empty archive list", { filePath });
			return new Set();
		}
		return new Set(
			(parsed as ArchivedFilePayload).archivedIds.filter(
				(id): id is string => typeof id === "string" && id.trim().length > 0,
			),
		);
	} catch (error) {
		log.warn("failed to read archived-sessions.json; falling back to empty archive list", {
			filePath,
			error: String(error),
		});
		return new Set();
	}
}

function writeArchivedIdsAtomic(filePath: string, ids: ReadonlySet<string>): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const payload: ArchivedFilePayload = {
		version: 1,
		archivedIds: [...ids].sort(),
	};
	const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
	try {
		writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmpPath, filePath);
		chmodSync(filePath, 0o600);
	} catch (error) {
		try {
			if (existsSync(tmpPath)) unlinkSync(tmpPath);
		} catch (cleanupErr) {
			log.warn("failed to clean temp archive file", { tmpPath, error: String(cleanupErr) });
		}
		throw error;
	}
}

function assertArchivable(state: SessionArchiveGuardState | undefined): void {
	if (!state) return;
	if (state.streaming || state.compacting) {
		throw new Error(ARCHIVE_ERROR_RUNNING);
	}
	if (state.queuedCount > 0) {
		throw new Error(ARCHIVE_ERROR_QUEUED);
	}
	if (state.pendingApprovalCount > 0 || state.pendingAskCount > 0) {
		throw new Error(ARCHIVE_ERROR_PENDING);
	}
}

/**
 * Drone-private session archive registry stored under `<agentDir>/drone/archived-sessions.json`.
 * Never touches shared `~/.pi/agent/sessions/` files.
 */
export class SessionArchiveService {
	private readonly filePath: string;
	private cached: Set<string> | null = null;

	constructor(private readonly deps: SessionArchiveDeps = {}) {
		this.filePath = resolveArchiveFilePath(deps.agentDir);
	}

	get storagePath(): string {
		return this.filePath;
	}

	private load(): Set<string> {
		this.cached ??= readArchivedIds(this.filePath);
		return this.cached;
	}

	isArchived(sessionId: string): boolean {
		return this.load().has(sessionId);
	}

	listArchivedSessionIds(): string[] {
		return [...this.load()].sort();
	}

	archiveSession(sessionId: string): void {
		const id = sessionId.trim();
		if (!id) throw new Error("Invalid sessionId");
		assertArchivable(this.deps.getGuardState?.(id));
		const set = this.load();
		if (set.has(id)) return;
		const next = new Set(set);
		next.add(id);
		writeArchivedIdsAtomic(this.filePath, next);
		this.cached = next;
	}

	unarchiveSession(sessionId: string): void {
		const id = sessionId.trim();
		if (!id) throw new Error("Invalid sessionId");
		const set = this.load();
		if (!set.has(id)) return;
		const next = new Set(set);
		next.delete(id);
		writeArchivedIdsAtomic(this.filePath, next);
		this.cached = next;
	}

	forgetSession(sessionId: string): void {
		const set = this.load();
		if (!set.has(sessionId)) return;
		const next = new Set(set);
		next.delete(sessionId);
		writeArchivedIdsAtomic(this.filePath, next);
		this.cached = next;
	}
}
