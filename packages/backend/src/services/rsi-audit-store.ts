import * as fs from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import type { RsiAuditReport, RsiAuditReportSummary, RsiCalibrationSample } from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "@gyoungwe/drone-contracts/atomic-write";
import { RSI_MAX_USER_SAMPLE_CHARS, scrubRsiText } from "./rsi-audit-collector";

export const RSI_MAX_AUDIT_RUNS = 26;
export const RSI_MAX_LAYA_REGRESSION_CASES = 200;
const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,100}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = fs.constants.O_RDONLY | NOFOLLOW;
const VALID_QUESTIONS = new Set(["bot-dispatch.v1", "recall-gate.v1", "memory-write-gate.v1"]);

export const rsiAuditsRoot = (agentDir: string): string => join(agentDir, "drone", "rsi-audits");
export const rsiBenchmarksRoot = (agentDir: string): string => join(agentDir, "drone", "rsi-benchmarks");
export const layaRegressionPath = (agentDir: string): string =>
	join(rsiBenchmarksRoot(agentDir), "laya-regression.json");

export function sanitizeRsiId(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("..") || trimmed.endsWith(".") || !SAFE_ID_RE.test(trimmed)) {
		throw new Error(`Invalid RSI identifier: ${raw}`);
	}
	return trimmed;
}

function lstatSafe(target: string): fs.Stats | null {
	try {
		return fs.lstatSync(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function assertNotSymlink(target: string, expected?: "file" | "dir"): void {
	const st = lstatSafe(target);
	if (!st) return;
	if (st.isSymbolicLink()) throw new Error(`Refusing symlinked RSI path: ${target}`);
	if (expected === "dir" && !st.isDirectory()) throw new Error(`Expected directory: ${target}`);
	if (expected === "file" && !st.isFile()) throw new Error(`Expected regular file: ${target}`);
}

export function assertSafeRsiPath(targetPath: string, kind: "file" | "dir" = "file"): void {
	const resolved = resolve(targetPath);
	const root = parse(resolved).root;
	const startDir = kind === "dir" ? resolved : dirname(resolved);
	assertNotSymlink(startDir, "dir");
	for (let cur = dirname(startDir); cur !== root && dirname(cur) !== root; ) {
		assertNotSymlink(cur, "dir");
		const next = dirname(cur);
		if (next === cur) break;
		cur = next;
	}
	if (kind === "file") assertNotSymlink(resolved, "file");
}

function ensurePrivateDir(dir: string): void {
	assertSafeRsiPath(dir, "dir");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
	assertSafeRsiPath(dir, "dir");
}

function writePrivateFile(filePath: string, content: string): void {
	ensurePrivateDir(dirname(filePath));
	assertSafeRsiPath(filePath, "file");
	atomicWriteFileSync(filePath, content, {
		mkdir: false,
		mode: 0o600,
		beforeCommit: () => assertSafeRsiPath(filePath, "file"),
	});
}

function readSafeJson<T>(filePath: string): T | null {
	assertSafeRsiPath(filePath, "file");
	let fd: number;
	try {
		fd = fs.openSync(filePath, READ_FLAGS);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return null;
		if (code === "ELOOP") throw new Error(`Refusing symlinked RSI path: ${filePath}`);
		throw error;
	}
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size === 0 || st.size > MAX_REPORT_BYTES) return null;
		const buf = Buffer.allocUnsafe(st.size);
		let offset = 0;
		while (offset < st.size) {
			const n = fs.readSync(fd, buf, offset, st.size - offset, null);
			if (n <= 0) break;
			offset += n;
		}
		return JSON.parse(buf.subarray(0, offset).toString("utf8")) as T;
	} finally {
		fs.closeSync(fd);
	}
}

export function auditRunDir(agentDir: string, runId: string): string {
	return join(rsiAuditsRoot(agentDir), sanitizeRsiId(runId));
}

export function saveAuditBundleFile(agentDir: string, runId: string, bundleJson: string): string {
	const filePath = join(auditRunDir(agentDir, runId), "audit-bundle.json");
	writePrivateFile(filePath, `${bundleJson}\n`);
	return filePath;
}

function pruneOldRuns(agentDir: string, maxRuns = RSI_MAX_AUDIT_RUNS): void {
	const root = rsiAuditsRoot(agentDir);
	if (!lstatSafe(root)) return;
	assertSafeRsiPath(root, "dir");
	const dirs: { path: string; sortKey: string }[] = [];
	for (const name of fs.readdirSync(root)) {
		if (!SAFE_ID_RE.test(name)) continue;
		const full = join(root, name);
		const st = lstatSafe(full);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		const report = readSafeJson<RsiAuditReport>(join(full, "report.json"));
		dirs.push({ path: full, sortKey: report?.createdAt ?? new Date(st.mtimeMs).toISOString() });
	}
	if (dirs.length <= maxRuns) return;
	dirs.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.path.localeCompare(b.path));
	for (const item of dirs.slice(0, dirs.length - maxRuns)) {
		fs.rmSync(item.path, { recursive: true, force: true });
	}
}

export function saveAuditReport(
	agentDir: string,
	report: RsiAuditReport,
	maxRuns = RSI_MAX_AUDIT_RUNS,
): string {
	const runDir = auditRunDir(agentDir, report.runId);
	ensurePrivateDir(runDir);
	writePrivateFile(join(runDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
	writePrivateFile(join(runDir, "report.md"), `${report.summaryMarkdown.trim()}\n`);
	const proposalsDir = join(runDir, "proposals");
	for (const card of report.proposals) {
		const safePropId = sanitizeRsiId(card.id);
		if (card.kind === "harness_patch" && card.harnessPatch) {
			writePrivateFile(
				join(proposalsDir, `${safePropId}.harness-patch.json`),
				`${JSON.stringify({ ...card.harnessPatch, regressionGate: card.regressionGate }, null, 2)}\n`,
			);
		} else if (card.kind === "skill_draft" && card.skillDraft) {
			const draftDir = join(proposalsDir, `${safePropId}.skill-draft`);
			writePrivateFile(join(draftDir, "SKILL.md"), card.skillDraft.content);
			writePrivateFile(
				join(draftDir, "draft-meta.json"),
				`${JSON.stringify({ ...card.skillDraft, content: undefined }, null, 2)}\n`,
			);
		} else if (card.kind === "laya_regression" && card.layaRegression) {
			writePrivateFile(
				join(proposalsDir, `${safePropId}.calibration-cases.json`),
				`${JSON.stringify(card.layaRegression.cases, null, 2)}\n`,
			);
		}
	}
	pruneOldRuns(agentDir, maxRuns);
	return join(runDir, "report.json");
}

export function updateAuditReport(agentDir: string, report: RsiAuditReport): void {
	const filePath = join(auditRunDir(agentDir, report.runId), "report.json");
	writePrivateFile(filePath, `${JSON.stringify(report, null, 2)}\n`);
}

export function getAuditReport(agentDir: string, runId: string): RsiAuditReport | null {
	return readSafeJson<RsiAuditReport>(join(auditRunDir(agentDir, runId), "report.json"));
}

export function listAuditReports(agentDir: string, limit = 26): RsiAuditReportSummary[] {
	const root = rsiAuditsRoot(agentDir);
	if (!lstatSafe(root)) return [];
	assertSafeRsiPath(root, "dir");
	const reports: RsiAuditReport[] = [];
	for (const name of fs.readdirSync(root)) {
		if (!SAFE_ID_RE.test(name)) continue;
		const full = join(root, name);
		const st = lstatSafe(full);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		try {
			const report = readSafeJson<RsiAuditReport>(join(full, "report.json"));
			if (report?.version === 1) reports.push(report);
		} catch {
			// Skip unreadable run.
		}
	}
	reports.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId));
	const cap = Math.max(1, Math.min(100, Math.floor(limit)));
	return reports.slice(0, cap).map((r) => ({
		runId: r.runId,
		createdAt: r.createdAt,
		status: r.status,
		scannedSessions: r.health.scannedSessions,
		pendingProposals: r.proposals.filter((p) => p.status === "pending").length,
		totalProposals: r.proposals.length,
		blockedCandidates: r.blockedCandidates.length,
		auditTokensUsed: r.health.auditTokensUsed,
		auditDurationMs: r.health.auditDurationMs,
	}));
}

function scrubSampleValue(val: unknown, projectRoots: readonly string[]): unknown {
	if (typeof val === "string") return scrubRsiText(val, RSI_MAX_USER_SAMPLE_CHARS, projectRoots);
	if (Array.isArray(val)) return val.map((item) => scrubSampleValue(item, projectRoots));
	if (val && typeof val === "object") {
		return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, scrubSampleValue(v, projectRoots)]));
	}
	return val;
}

export function sanitizeCalibrationSample(
	raw: RsiCalibrationSample,
	runId: string,
	projectRoots: readonly string[] = [],
): RsiCalibrationSample | null {
	if (!raw || typeof raw.id !== "string" || !VALID_QUESTIONS.has(raw.question)) return null;
	if (!raw.input || typeof raw.input !== "object" || !raw.expected || typeof raw.expected !== "object")
		return null;
	return {
		id: sanitizeRsiId(raw.id),
		question: raw.question,
		input: scrubSampleValue(raw.input, projectRoots) as Readonly<Record<string, unknown>>,
		expected: scrubSampleValue(raw.expected, projectRoots) as Readonly<Record<string, unknown>>,
		...(raw.sourceTraceRef ? { sourceTraceRef: scrubRsiText(raw.sourceTraceRef, 120, projectRoots) } : {}),
		addedAt: raw.addedAt ?? new Date().toISOString(),
		sourceRunId: raw.sourceRunId ?? runId,
		...(raw.disabled ? { disabled: true } : {}),
	};
}

export function readLayaRegressionCases(agentDir: string): RsiCalibrationSample[] {
	const file = layaRegressionPath(agentDir);
	const parsed = readSafeJson<unknown>(file);
	return Array.isArray(parsed) ? (parsed as RsiCalibrationSample[]) : [];
}

function applyStratifiedCap(cases: readonly RsiCalibrationSample[]): RsiCalibrationSample[] {
	if (cases.length <= RSI_MAX_LAYA_REGRESSION_CASES) return [...cases];
	const byQuestion = new Map<string, RsiCalibrationSample[]>();
	for (const item of cases) {
		const list = byQuestion.get(item.question) ?? [];
		list.push(item);
		byQuestion.set(item.question, list);
	}
	const kept = new Map<string, RsiCalibrationSample>();
	for (const list of byQuestion.values()) {
		for (const item of list.slice(-10)) kept.set(item.id, item);
	}
	for (const item of [...cases].reverse()) {
		if (kept.size >= RSI_MAX_LAYA_REGRESSION_CASES) break;
		kept.set(item.id, item);
	}
	return cases.filter((c) => kept.has(c.id));
}

export function appendLayaRegressionCases(
	agentDir: string,
	runId: string,
	incoming: readonly RsiCalibrationSample[],
	projectRoots: readonly string[] = [],
): { appendedCount: number; totalCount: number; targetPath: string } {
	const filePath = layaRegressionPath(agentDir);
	const existing = readLayaRegressionCases(agentDir);
	const seenKeys = new Set(existing.map((c) => `${c.question}:${JSON.stringify(c.input)}`));
	const seenIds = new Set(existing.map((c) => c.id));
	const merged = [...existing];
	let appendedCount = 0;

	for (const raw of incoming) {
		const clean = sanitizeCalibrationSample(raw, runId, projectRoots);
		if (!clean) continue;
		const key = `${clean.question}:${JSON.stringify(clean.input)}`;
		if (seenIds.has(clean.id) || seenKeys.has(key)) continue;
		seenIds.add(clean.id);
		seenKeys.add(key);
		merged.push(clean);
		appendedCount += 1;
	}
	const capped = applyStratifiedCap(merged);
	writePrivateFile(filePath, `${JSON.stringify(capped, null, 2)}\n`);
	return { appendedCount, totalCount: capped.length, targetPath: filePath };
}
