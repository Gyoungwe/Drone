import * as fs from "node:fs";
import { dirname, join } from "node:path";
import type { RsiAuditReport, RsiAuditReportSummary, RsiCalibrationSample } from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "@gyoungwe/drone-contracts/atomic-write";
import { RSI_MAX_USER_SAMPLE_CHARS, scrubRsiText } from "./rsi-audit-collector";
import {
	assertContainedInRoot,
	assertSafeRsiPath,
	ensurePrivateDirTree,
	isWithinRootNoSymlink,
	lstatSafe,
	scrubRsiValue,
} from "./rsi-audit-scrub";

export { assertContainedInRoot, assertSafeRsiPath, ensurePrivateDirTree };

export const RSI_MAX_AUDIT_RUNS = 26;
export const RSI_MAX_LAYA_REGRESSION_CASES = 200;
const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,100}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const RESERVED_IDS = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const READ_FLAGS = fs.constants.O_RDONLY | NOFOLLOW;
const VALID_QUESTIONS = new Set(["bot-dispatch.v1", "recall-gate.v1", "memory-write-gate.v1"]);

export const rsiAuditsRoot = (agentDir: string): string => join(agentDir, "drone", "rsi-audits");
export const rsiBenchmarksRoot = (agentDir: string): string => join(agentDir, "drone", "rsi-benchmarks");
export const layaRegressionPath = (agentDir: string): string =>
	join(rsiBenchmarksRoot(agentDir), "laya-regression.json");

export function sanitizeRsiId(raw: string): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (
		!trimmed ||
		trimmed.includes("..") ||
		trimmed.endsWith(".") ||
		RESERVED_IDS.has(trimmed) ||
		WINDOWS_RESERVED_RE.test(trimmed) ||
		!SAFE_ID_RE.test(trimmed)
	) {
		throw new Error(`Invalid RSI identifier: ${String(raw)}`);
	}
	return trimmed;
}

function writePrivateFile(rootDir: string, filePath: string, content: string): void {
	ensurePrivateDirTree(rootDir, dirname(filePath));
	assertSafeRsiPath(filePath, "file");
	assertContainedInRoot(rootDir, filePath);
	atomicWriteFileSync(filePath, content, {
		mkdir: false,
		mode: 0o600,
		beforeCommit: () => {
			assertSafeRsiPath(filePath, "file");
			assertContainedInRoot(rootDir, filePath);
		},
	});
}

function readSafeJson<T>(filePath: string, rootDir?: string): T | null {
	assertSafeRsiPath(filePath, "file");
	if (rootDir) assertContainedInRoot(rootDir, filePath);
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
		if (!NOFOLLOW) {
			assertSafeRsiPath(filePath, "file");
			if (rootDir) assertContainedInRoot(rootDir, filePath);
		}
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
	const root = rsiAuditsRoot(agentDir);
	const filePath = join(auditRunDir(agentDir, runId), "audit-bundle.json");
	writePrivateFile(root, filePath, `${bundleJson}\n`);
	return filePath;
}

function pruneOldRuns(agentDir: string, maxRuns = RSI_MAX_AUDIT_RUNS): void {
	const root = rsiAuditsRoot(agentDir);
	if (!lstatSafe(root)) return;
	assertSafeRsiPath(root, "dir");
	const dirs: { path: string; sortKey: string }[] = [];
	for (const name of fs.readdirSync(root)) {
		if (!SAFE_ID_RE.test(name) || WINDOWS_RESERVED_RE.test(name)) continue;
		const full = join(root, name);
		const st = lstatSafe(full);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		const report = readSafeJson<RsiAuditReport>(join(full, "report.json"), root);
		dirs.push({ path: full, sortKey: report?.createdAt ?? new Date(st.mtimeMs).toISOString() });
	}
	if (dirs.length <= maxRuns) return;
	dirs.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.path.localeCompare(b.path));
	for (const item of dirs.slice(0, dirs.length - maxRuns)) {
		if (!isWithinRootNoSymlink(root, item.path)) continue;
		fs.rmSync(item.path, { recursive: true, force: true });
	}
}

export function saveAuditReport(
	agentDir: string,
	report: RsiAuditReport,
	maxRuns = RSI_MAX_AUDIT_RUNS,
): string {
	const root = rsiAuditsRoot(agentDir);
	const runDir = auditRunDir(agentDir, report.runId);
	ensurePrivateDirTree(root, runDir);
	writePrivateFile(root, join(runDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
	writePrivateFile(root, join(runDir, "report.md"), `${report.summaryMarkdown.trim()}\n`);
	const proposalsDir = join(runDir, "proposals");
	for (const card of report.proposals) {
		const safePropId = sanitizeRsiId(card.id);
		if (card.kind === "harness_patch" && card.harnessPatch) {
			writePrivateFile(
				root,
				join(proposalsDir, `${safePropId}.harness-patch.json`),
				`${JSON.stringify({ ...card.harnessPatch, regressionGate: card.regressionGate }, null, 2)}\n`,
			);
		} else if (card.kind === "skill_draft" && card.skillDraft) {
			const draftDir = join(proposalsDir, `${safePropId}.skill-draft`);
			writePrivateFile(root, join(draftDir, "SKILL.md"), card.skillDraft.content);
			writePrivateFile(
				root,
				join(draftDir, "draft-meta.json"),
				`${JSON.stringify({ ...card.skillDraft, content: undefined }, null, 2)}\n`,
			);
		} else if (card.kind === "laya_regression" && card.layaRegression) {
			writePrivateFile(
				root,
				join(proposalsDir, `${safePropId}.calibration-cases.json`),
				`${JSON.stringify(card.layaRegression.cases, null, 2)}\n`,
			);
		}
	}
	pruneOldRuns(agentDir, maxRuns);
	return join(runDir, "report.json");
}

export function updateAuditReport(agentDir: string, report: RsiAuditReport): void {
	const root = rsiAuditsRoot(agentDir);
	const filePath = join(auditRunDir(agentDir, report.runId), "report.json");
	writePrivateFile(root, filePath, `${JSON.stringify(report, null, 2)}\n`);
}

export function getAuditReport(agentDir: string, runId: string): RsiAuditReport | null {
	const root = rsiAuditsRoot(agentDir);
	return readSafeJson<RsiAuditReport>(join(auditRunDir(agentDir, runId), "report.json"), root);
}

export function listAuditReports(agentDir: string, limit = 26): RsiAuditReportSummary[] {
	const root = rsiAuditsRoot(agentDir);
	if (!lstatSafe(root)) return [];
	assertSafeRsiPath(root, "dir");
	const reports: RsiAuditReport[] = [];
	for (const name of fs.readdirSync(root)) {
		if (!SAFE_ID_RE.test(name) || WINDOWS_RESERVED_RE.test(name)) continue;
		const full = join(root, name);
		const st = lstatSafe(full);
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		try {
			const report = readSafeJson<RsiAuditReport>(join(full, "report.json"), root);
			if (report?.version === 1) reports.push(report);
		} catch {
			// Skip unreadable run.
		}
	}
	reports.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.runId.localeCompare(a.runId));
	const cap =
		typeof limit === "number" && Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 26;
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

export function sanitizeCalibrationSample(
	raw: RsiCalibrationSample,
	runId: string,
	projectRoots: readonly string[] = [],
): RsiCalibrationSample | null {
	if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !VALID_QUESTIONS.has(raw.question))
		return null;
	if (
		!raw.input ||
		typeof raw.input !== "object" ||
		Array.isArray(raw.input) ||
		!raw.expected ||
		typeof raw.expected !== "object" ||
		Array.isArray(raw.expected)
	) {
		return null;
	}
	let safeId: string;
	try {
		safeId = sanitizeRsiId(raw.id);
	} catch {
		return null;
	}
	const safeAddedAt =
		typeof raw.addedAt === "string" &&
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(raw.addedAt) &&
		Number.isFinite(Date.parse(raw.addedAt))
			? raw.addedAt
			: new Date().toISOString();
	return {
		id: safeId,
		question: raw.question,
		input: scrubRsiValue(raw.input, RSI_MAX_USER_SAMPLE_CHARS, projectRoots) as Readonly<
			Record<string, unknown>
		>,
		expected: scrubRsiValue(raw.expected, RSI_MAX_USER_SAMPLE_CHARS, projectRoots) as Readonly<
			Record<string, unknown>
		>,
		...(typeof raw.sourceTraceRef === "string" && raw.sourceTraceRef
			? { sourceTraceRef: scrubRsiText(raw.sourceTraceRef, 120, projectRoots) }
			: {}),
		addedAt: safeAddedAt,
		sourceRunId: sanitizeRsiId(runId),
		...(raw.disabled === true ? { disabled: true } : {}),
	};
}

export function readLayaRegressionCases(agentDir: string): RsiCalibrationSample[] {
	const file = layaRegressionPath(agentDir);
	const parsed = readSafeJson<unknown>(file, rsiBenchmarksRoot(agentDir));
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
	writePrivateFile(rsiBenchmarksRoot(agentDir), filePath, `${JSON.stringify(capped, null, 2)}\n`);
	return { appendedCount, totalCount: capped.length, targetPath: filePath };
}
