import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type * as T from "../types-telemetry";
import {
	asObj,
	CONFIRM_KINDS,
	isPlainObj,
	pickInts,
	safeInt,
	safeIso,
	safeNum,
	sanitizeSkills,
	sanitizeTools,
	sanitizeTurns,
	TELEMETRY_MAX_TURNS,
} from "./session-telemetry-normalize";

export { TELEMETRY_MAX_TURNS };
export const TELEMETRY_MAX_SESSIONS = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,120}$/;
const WIN_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const RESERVED = new Set([".", "..", "__proto__", "constructor", "prototype"]);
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
	return s &&
		!s.includes("..") &&
		!s.endsWith(".") &&
		!RESERVED.has(s) &&
		!WIN_DEVICE_RE.test(s) &&
		SAFE_ID_RE.test(s)
		? s
		: undefined;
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

const MEM_KEYS = [
	"recallTriggers",
	"recalledItems",
	"proposalTriggers",
	"adoptedCount",
	"dismissedCount",
] as const;
const KNOW_KEYS = [
	"recallTriggers",
	"recalledNotes",
	"wikiProposalTriggers",
	"adoptedCount",
	"dismissedCount",
] as const;
const TOOL_KEYS = ["totalCalls", "succeededCalls", "failedCalls"] as const;
const CONF_KEYS = ["totalPrompts", "approvedCount", "rejectedCount"] as const;
const USE_KEYS = ["requests", "totalTokens", "inputTokens", "outputTokens", "cacheReadTokens"] as const;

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
	const [inputTokens, outputTokens, cacheReadTokens, requests] = [
		safeInt(record.usage.inputTokens),
		safeInt(record.usage.outputTokens),
		safeInt(record.usage.cacheReadTokens),
		safeInt(record.usage.requests),
	];
	const totalTokens = Math.max(
		safeInt(record.usage.totalTokens),
		inputTokens + outputTokens + cacheReadTokens,
	);
	const denom = inputTokens + cacheReadTokens;
	const rawRate = denom > 0 ? cacheReadTokens / denom : Number.NaN;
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
			requests,
			totalTokens,
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheHitRate: Number.isFinite(rawRate) ? roundRate(Math.min(1, Math.max(0, rawRate))) : null,
			costUsd: roundUsd(safeNum(record.usage.costUsd)),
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
		if (!st.isFile() || st.size === 0) throw new Error(`Expected regular telemetry file: ${filePath}`);
		if (st.size > MAX_FILE_BYTES) throw new Error(`Telemetry file exceeds size limit: ${filePath}`);
		const chunks: Buffer[] = [];
		const scratch = Buffer.allocUnsafe(Math.min(64 * 1024, st.size + 1));
		let total = 0;
		for (;;) {
			const n = fs.readSync(fd, scratch, 0, scratch.length, null);
			if (n <= 0) break;
			total += n;
			if (total > MAX_FILE_BYTES) throw new Error(`Telemetry file exceeds size limit: ${filePath}`);
			chunks.push(Buffer.from(scratch.subarray(0, n)));
		}
		return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as unknown;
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
	if (!isPlainObj(parsed) || parsed.version !== 1 || sanitizeSessionId(parsed.sessionId) !== safeId)
		return null;
	const base = emptySessionTelemetry(safeId, typeof parsed.title === "string" ? parsed.title : "新会话");
	const createdAt = safeIso(parsed.createdAt, base.createdAt);
	const updatedAt = safeIso(parsed.updatedAt, createdAt);
	const [conf, tools, skills, use, rout] = [
		asObj(parsed.confirmations),
		asObj(parsed.tools),
		asObj(parsed.skills),
		asObj(parsed.usage),
		asObj(parsed.routing),
	];
	const byKind = pickInts(asObj(conf?.byKind), CONFIRM_KINDS);
	const byTool = sanitizeTools(tools?.byTool);
	const bySkill = sanitizeSkills(skills?.bySkill, updatedAt, sanitizeSessionId);
	return recomputeTelemetry({
		...base,
		createdAt,
		updatedAt,
		routing: { ...base.routing, turns: sanitizeTurns(rout?.turns, updatedAt) },
		tools: { ...pickInts(tools, TOOL_KEYS), byTool },
		skills: { totalReads: safeInt(skills?.totalReads), uniqueCount: bySkill.length, bySkill },
		memory: pickInts(asObj(parsed.memory), MEM_KEYS),
		knowledge: pickInts(asObj(parsed.knowledge), KNOW_KEYS),
		confirmations: { ...pickInts(conf, CONF_KEYS), byKind },
		usage: { ...pickInts(use, USE_KEYS), cacheHitRate: null, costUsd: safeNum(use?.costUsd) },
	});
}

function pruneTelemetryDir(dir: string, maxSessions = TELEMETRY_MAX_SESSIONS): void {
	const cap =
		typeof maxSessions === "number" && Number.isFinite(maxSessions) && maxSessions >= 1
			? Math.floor(maxSessions)
			: TELEMETRY_MAX_SESSIONS;
	const files: Array<{ path: string; sortKey: string }> = [];
	for (const name of fs.readdirSync(dir)) {
		if (!name.endsWith(".json") || !sanitizeSessionId(name.slice(0, -5))) continue;
		const full = join(dir, name);
		const st = safeLstat(full);
		if (st && !st.isSymbolicLink() && st.isFile())
			files.push({ path: full, sortKey: new Date(st.mtimeMs).toISOString() });
	}
	if (files.length <= cap) return;
	for (const item of files) {
		try {
			const p = readJsonSafe(item.path) as { updatedAt?: unknown } | undefined;
			if (typeof p?.updatedAt === "string" && Number.isFinite(Date.parse(p.updatedAt)))
				item.sortKey = p.updatedAt;
		} catch {
			// Keep mtime fallback.
		}
	}
	files.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.path.localeCompare(b.path));
	for (const item of files.slice(0, files.length - cap)) tryUnlink(item.path);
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
