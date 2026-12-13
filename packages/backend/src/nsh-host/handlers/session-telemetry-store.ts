import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type * as T from "../types-telemetry";

export const TELEMETRY_MAX_SESSIONS = 200;
export const TELEMETRY_MAX_TURNS = 200;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,120}$/;
const RESERVED = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const CONFIRM_KINDS: readonly T.ConfirmationKind[] = [
	"ask_user",
	"permission",
	"script_approval",
	"plan_freeze",
	"proposal_review",
	"other",
];
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const READ_FLAGS = fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK;
const EXCL_WRITE = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW;

export const roundRate = (v: number): number => Math.round(v * 10_000) / 10_000;
export const roundUsd = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
export const telemetryDirPath = (agentDir: string): string => join(agentDir, "drone", "session-telemetry");

export function sanitizeSessionId(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const s = raw.trim();
	return s && !s.includes("..") && !RESERVED.has(s) && SAFE_ID_RE.test(s) ? s : undefined;
}

export function telemetryFilePath(agentDir: string, sessionId: string): string {
	const safeId = sanitizeSessionId(sessionId);
	if (!safeId) throw new Error("Invalid sessionId");
	return join(telemetryDirPath(agentDir), `${safeId}.json`);
}

function safeLstat(target: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function tryUnlink(target: string): void {
	try {
		fs.unlinkSync(target);
	} catch {
		// Best-effort cleanup.
	}
}

function assertNoSymlink(target: string, expected?: "file" | "dir"): void {
	const st = safeLstat(target);
	if (!st) return;
	if (st.isSymbolicLink()) throw new Error(`Refusing symlinked telemetry path: ${target}`);
	if (expected === "dir" && !st.isDirectory()) throw new Error(`Expected directory: ${target}`);
	if (expected === "file" && !st.isFile()) throw new Error(`Expected regular file: ${target}`);
}

export function assertSafeTelemetryPath(filePath: string, kind: "file" | "dir" = "file"): void {
	const resolved = resolve(filePath);
	const root = parse(resolved).root;
	const startDir = kind === "dir" ? resolved : dirname(resolved);
	assertNoSymlink(startDir, "dir");
	for (let cur = dirname(startDir); cur !== root && dirname(cur) !== root; ) {
		assertNoSymlink(cur, "dir");
		const next = dirname(cur);
		if (next === cur) break;
		cur = next;
	}
	if (kind === "file") assertNoSymlink(resolved, "file");
}

export function emptyByKind(): Record<T.ConfirmationKind, number> {
	const out: Record<T.ConfirmationKind, number> = Object.create(null);
	for (const k of CONFIRM_KINDS) out[k] = 0;
	return out;
}

export function emptySessionTelemetry(
	sessionId: string,
	title = "新会话",
	nowIso = new Date().toISOString(),
): T.SessionAcceptanceTelemetry {
	return {
		version: 1,
		sessionId,
		title: title.trim().slice(0, 120) || "新会话",
		createdAt: nowIso,
		updatedAt: nowIso,
		routing: {
			totalTurns: 0,
			evaluatedTurns: 0,
			hits: 0,
			misses: 0,
			unverified: 0,
			accuracy: null,
			fallbackCount: 0,
			turns: [],
		},
		tools: { totalCalls: 0, succeededCalls: 0, failedCalls: 0, byTool: [] },
		skills: { totalReads: 0, uniqueCount: 0, bySkill: [] },
		memory: { recallTriggers: 0, recalledItems: 0, proposalTriggers: 0, adoptedCount: 0, dismissedCount: 0 },
		knowledge: {
			recallTriggers: 0,
			recalledNotes: 0,
			wikiProposalTriggers: 0,
			adoptedCount: 0,
			dismissedCount: 0,
		},
		confirmations: { totalPrompts: 0, byKind: emptyByKind(), approvedCount: 0, rejectedCount: 0 },
		usage: {
			requests: 0,
			totalTokens: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheHitRate: null,
			costUsd: 0,
		},
	};
}

export function recomputeTelemetry(record: T.SessionAcceptanceTelemetry): T.SessionAcceptanceTelemetry {
	const turns = record.routing.turns.slice(-TELEMETRY_MAX_TURNS);
	let [hits, misses, unverified, fallbackCount] = [0, 0, 0, 0];
	for (const t of turns) {
		if (t.fallbackToRules) fallbackCount += 1;
		const v = t.manualVerdict ?? t.matchVerdict;
		if (v === "hit") hits += 1;
		else if (v === "miss") misses += 1;
		else unverified += 1;
	}
	const evaluatedTurns = hits + misses;
	const denom = record.usage.inputTokens + record.usage.cacheReadTokens;
	return {
		...record,
		routing: {
			totalTurns: turns.length,
			evaluatedTurns,
			hits,
			misses,
			unverified,
			accuracy: evaluatedTurns > 0 ? roundRate(hits / evaluatedTurns) : null,
			fallbackCount,
			turns,
		},
		skills: { ...record.skills, uniqueCount: record.skills.bySkill.length },
		usage: {
			...record.usage,
			cacheHitRate: denom > 0 ? roundRate(record.usage.cacheReadTokens / denom) : null,
			costUsd: roundUsd(record.usage.costUsd),
		},
	};
}

function readJsonSafe(filePath: string): unknown | undefined {
	assertSafeTelemetryPath(filePath, "file");
	let fd: number;
	try {
		fd = fs.openSync(filePath, READ_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") throw new Error(`Refusing symlinked telemetry path: ${filePath}`);
		throw error;
	}
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) {
			throw new Error(`Expected regular telemetry file: ${filePath}`);
		}
		return JSON.parse(fs.readFileSync(fd, "utf8")) as unknown;
	} finally {
		fs.closeSync(fd);
	}
}

export function readSessionTelemetry(
	agentDir: string,
	sessionId: string,
): T.SessionAcceptanceTelemetry | null {
	const safeId = sanitizeSessionId(sessionId);
	if (!safeId) throw new Error("Invalid sessionId");
	const parsed = readJsonSafe(telemetryFilePath(agentDir, safeId));
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const rec = parsed as Partial<T.SessionAcceptanceTelemetry>;
	if (rec.version !== 1 || sanitizeSessionId(rec.sessionId) !== safeId) return null;
	const base = emptySessionTelemetry(safeId, typeof rec.title === "string" ? rec.title : "新会话");
	const byKind = emptyByKind();
	const raw = rec.confirmations?.byKind as Record<string, unknown> | undefined;
	if (raw && typeof raw === "object") {
		for (const k of CONFIRM_KINDS) {
			const v = Object.hasOwn(raw, k) ? raw[k] : 0;
			byKind[k] = typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
		}
	}
	return recomputeTelemetry({
		...base,
		...rec,
		version: 1,
		sessionId: safeId,
		confirmations: { ...base.confirmations, ...rec.confirmations, byKind },
		routing: {
			...base.routing,
			...rec.routing,
			turns: Array.isArray(rec.routing?.turns) ? rec.routing.turns : [],
		},
		tools: { ...base.tools, ...rec.tools, byTool: Array.isArray(rec.tools?.byTool) ? rec.tools.byTool : [] },
		skills: {
			...base.skills,
			...rec.skills,
			bySkill: Array.isArray(rec.skills?.bySkill) ? rec.skills.bySkill : [],
		},
		memory: { ...base.memory, ...rec.memory },
		knowledge: { ...base.knowledge, ...rec.knowledge },
		usage: { ...base.usage, ...rec.usage },
	});
}

function pruneTelemetryDir(dir: string, maxSessions = TELEMETRY_MAX_SESSIONS): void {
	const files: Array<{ path: string; sortKey: string }> = [];
	for (const name of fs.readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const full = join(dir, name);
		const st = safeLstat(full);
		if (st && !st.isSymbolicLink() && st.isFile())
			files.push({ path: full, sortKey: new Date(st.mtimeMs).toISOString() });
	}
	if (files.length <= maxSessions) return;
	for (const item of files) {
		try {
			const p = readJsonSafe(item.path) as { updatedAt?: unknown } | undefined;
			if (typeof p?.updatedAt === "string" && p.updatedAt) item.sortKey = p.updatedAt;
		} catch {
			// Keep mtime fallback.
		}
	}
	files.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.path.localeCompare(b.path));
	for (const item of files.slice(0, files.length - maxSessions)) tryUnlink(item.path);
}

export function writeSessionTelemetry(
	agentDir: string,
	record: T.SessionAcceptanceTelemetry,
	maxSessions = TELEMETRY_MAX_SESSIONS,
): T.SessionAcceptanceTelemetry {
	const safeId = sanitizeSessionId(record.sessionId);
	if (!safeId) throw new Error("Invalid sessionId");
	const filePath = telemetryFilePath(agentDir, safeId);
	const dir = dirname(filePath);
	assertSafeTelemetryPath(filePath, "file");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertSafeTelemetryPath(filePath, "file");
	const normalized = recomputeTelemetry({ ...record, sessionId: safeId });
	const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	let createdTmp = false;
	try {
		const fd = fs.openSync(tmpPath, EXCL_WRITE, 0o600);
		createdTmp = true;
		try {
			fs.writeFileSync(fd, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
			if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
		} finally {
			fs.closeSync(fd);
		}
		assertSafeTelemetryPath(filePath, "file");
		fs.renameSync(tmpPath, filePath);
		createdTmp = false;
	} finally {
		if (createdTmp) tryUnlink(tmpPath);
	}
	pruneTelemetryDir(dir, maxSessions);
	return normalized;
}

export function listStoredTelemetry(agentDir: string, limit?: number): T.SessionAcceptanceTelemetry[] {
	const dir = telemetryDirPath(agentDir);
	if (!safeLstat(dir)) return [];
	assertSafeTelemetryPath(dir, "dir");
	const records: T.SessionAcceptanceTelemetry[] = [];
	for (const name of fs.readdirSync(dir)) {
		const safeId = name.endsWith(".json") ? sanitizeSessionId(name.slice(0, -5)) : undefined;
		if (!safeId) continue;
		try {
			const rec = readSessionTelemetry(agentDir, safeId);
			if (rec) records.push(rec);
		} catch {
			// Skip unreadable entries.
		}
	}
	records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.sessionId.localeCompare(b.sessionId));
	const cap =
		typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : records.length;
	return records.slice(0, cap);
}
