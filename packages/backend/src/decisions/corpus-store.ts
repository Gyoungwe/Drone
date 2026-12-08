import { appendFile, chmod, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	DecisionCorpusClearResult,
	DecisionCorpusExportMode,
	DecisionCorpusExportResult,
	DecisionCorpusStats,
	DecisionFallbackReason,
} from "@drone/shared";
import { redactRecall } from "@gyoungwe/drone-harness/recall";
import { atomicWriteFile } from "../atomic-write";
import { droneDir } from "../storage/drone-dir";
import {
	DECISION_QUESTIONS,
	type DecisionQuestionId,
	type DecisionValue,
	isDecisionQuestionId,
} from "./questions";
import { scrubCommand } from "./scrub";

export const CORPUS_DIR_NAME = "decision-corpus";
const CORPUS_MAX_LINES_PER_QUESTION = 5_000;
export const TEACHER_RATIONALE_MAX_CHARS = 40;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export type CorpusLicenseTier = "user-outcome" | "open-weights" | "closed-api";
export type TeacherTrigger = "gray-zone" | "shadow-10pct";

export interface CorpusTeacherJudgment {
	readonly model: string;
	readonly trigger: TeacherTrigger;
	readonly licenseTier: CorpusLicenseTier;
	readonly expected: Readonly<Record<string, DecisionValue>>;
	readonly rationale: string;
}

export interface CorpusOutcome {
	readonly licenseTier: "user-outcome";
	readonly calledKnowledgeSearch?: boolean;
	readonly calledHarnessRecall?: boolean;
	readonly calledTemporalRecall?: boolean;
	readonly citedCandidates?: readonly string[];
	readonly candidateSlots?: Readonly<Record<string, string>>;
	readonly userAction?: "accepted" | "edited" | "rejected" | "overridden" | "ignored" | "dismissed" | null;
	readonly targetRoute?: string;
	readonly expected?: Readonly<Record<string, DecisionValue>>;
}

export interface CorpusEntryV1 {
	readonly v: 1;
	readonly traceId: string;
	readonly t: string;
	readonly question: DecisionQuestionId;
	readonly input: Readonly<Record<string, string | boolean>>;
	readonly jev: {
		readonly model: string;
		readonly source: "model" | "fallback";
		readonly reason?: DecisionFallbackReason;
		readonly verdicts: Readonly<Record<string, readonly [DecisionValue, number | null]>>;
	};
	readonly teacher: CorpusTeacherJudgment | null;
	readonly outcome: CorpusOutcome | null;
}

/** Double sanitization: passes text through both `decisions/scrub` and `redactRecall`, then cuts to `limit`. */
export function doubleScrubText(text: string, limit: number): string {
	const first = redactRecall(text);
	const second = scrubCommand(first).text;
	const final = redactRecall(second);
	return final.slice(0, Math.max(0, limit));
}

/** Sanitizes input strictly to the question's declared egress whitelist and character limits. */
function sanitizeCorpusInput(
	question: DecisionQuestionId,
	input: Readonly<Record<string, unknown>>,
): Record<string, string | boolean> {
	const spec = DECISION_QUESTIONS[question];
	const clean: Record<string, string | boolean> = {};
	for (const [field, value] of Object.entries(input)) {
		const limit = Object.hasOwn(spec.egress, field) ? spec.egress[field] : undefined;
		if (limit === undefined) continue;
		if (typeof value === "boolean") {
			clean[field] = value;
		} else if (typeof value === "string") {
			clean[field] = doubleScrubText(value, limit);
		}
	}
	return clean;
}

const scrubValue = (v: DecisionValue): DecisionValue => (typeof v === "string" ? doubleScrubText(v, 120) : v);

function sanitizeTeacher(teacher: CorpusTeacherJudgment | null): CorpusTeacherJudgment | null {
	if (!teacher) return null;
	return {
		model: doubleScrubText(teacher.model, 120),
		trigger: teacher.trigger,
		licenseTier: teacher.licenseTier,
		expected: Object.fromEntries(Object.entries(teacher.expected).map(([k, v]) => [k, scrubValue(v)])),
		rationale: doubleScrubText(teacher.rationale, TEACHER_RATIONALE_MAX_CHARS),
	};
}

function sanitizeOutcome(outcome: CorpusOutcome | null): CorpusOutcome | null {
	if (!outcome) return null;
	const {
		calledKnowledgeSearch,
		calledHarnessRecall,
		calledTemporalRecall,
		citedCandidates,
		candidateSlots,
		userAction,
		targetRoute,
		expected,
	} = outcome;
	return {
		licenseTier: "user-outcome",
		...(calledKnowledgeSearch !== undefined ? { calledKnowledgeSearch } : {}),
		...(calledHarnessRecall !== undefined ? { calledHarnessRecall } : {}),
		...(calledTemporalRecall !== undefined ? { calledTemporalRecall } : {}),
		...(citedCandidates
			? { citedCandidates: citedCandidates.slice(0, 12).map((item) => doubleScrubText(item, 160)) }
			: {}),
		...(candidateSlots
			? {
					candidateSlots: Object.fromEntries(
						Object.entries(candidateSlots)
							.slice(0, 12)
							.map(([k, v]) => [doubleScrubText(k, 16), doubleScrubText(v, 160)]),
					),
				}
			: {}),
		...(userAction !== undefined ? { userAction } : {}),
		...(targetRoute !== undefined ? { targetRoute: doubleScrubText(targetRoute, 120) } : {}),
		...(expected
			? { expected: Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, scrubValue(v)])) }
			: {}),
	};
}

function sanitizeEntry(entry: CorpusEntryV1): CorpusEntryV1 {
	const verdicts = Object.fromEntries(
		Object.entries(entry.jev.verdicts).map(([k, [v, conf]]) => [k, [scrubValue(v), conf] as const]),
	);
	return {
		v: 1,
		traceId: doubleScrubText(entry.traceId, 80),
		t: doubleScrubText(entry.t, 40),
		question: entry.question,
		input: sanitizeCorpusInput(entry.question, entry.input),
		jev: {
			model: doubleScrubText(entry.jev.model, 120),
			source: entry.jev.source,
			...(entry.jev.reason ? { reason: entry.jev.reason } : {}),
			verdicts,
		},
		teacher: sanitizeTeacher(entry.teacher),
		outcome: sanitizeOutcome(entry.outcome),
	};
}

function assertQuestionId(question: string): DecisionQuestionId {
	if (!isDecisionQuestionId(question)) throw new Error(`Invalid decision question id: ${question}`);
	return question;
}

async function ensureSecureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: DIR_MODE });
	await chmod(dir, DIR_MODE);
}

async function writeSecureFile(filePath: string, content: string, secureDir: boolean): Promise<void> {
	if (secureDir) await ensureSecureDir(dirname(filePath));
	await atomicWriteFile(filePath, content, { mode: FILE_MODE, mkdir: !secureDir });
}

export function parseCorpusJsonl(raw: string): CorpusEntryV1[] {
	const entries: CorpusEntryV1[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as Partial<CorpusEntryV1>;
			if (parsed.v === 1 && typeof parsed.question === "string" && isDecisionQuestionId(parsed.question)) {
				entries.push(parsed as CorpusEntryV1);
			}
		} catch {
			// Skip malformed trailing/corrupt line rather than losing the whole corpus file.
		}
	}
	return entries;
}

async function readQuestionRaw(filePath: string): Promise<string> {
	try {
		return await readFile(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "";
		throw error;
	}
}

async function readQuestionEntries(filePath: string): Promise<CorpusEntryV1[]> {
	return parseCorpusJsonl(await readQuestionRaw(filePath));
}

async function writeQuestionEntries(
	filePath: string,
	entries: readonly CorpusEntryV1[],
	maxLines = CORPUS_MAX_LINES_PER_QUESTION,
): Promise<void> {
	const bounded = entries.slice(-maxLines);
	const body = bounded.length > 0 ? `${bounded.map((e) => JSON.stringify(e)).join("\n")}\n` : "";
	await writeSecureFile(filePath, body, true);
}

const hasUntrustedTeacher = (entry: CorpusEntryV1): boolean =>
	entry.teacher !== null && entry.teacher.licenseTier !== "open-weights";

function filterCleanOpenEntries(entries: readonly CorpusEntryV1[]): CorpusEntryV1[] {
	return entries
		.filter((entry) => !hasUntrustedTeacher(entry) || entry.outcome !== null)
		.map((entry) => (hasUntrustedTeacher(entry) ? { ...entry, teacher: null } : entry));
}

export interface DecisionCorpusStore {
	corpusDir(): string;
	filePathFor(question: DecisionQuestionId): string;
	append(entry: CorpusEntryV1): Promise<CorpusEntryV1>;
	patchByTraceId(
		question: DecisionQuestionId,
		traceId: string,
		patch: { teacher?: CorpusTeacherJudgment; outcome?: CorpusOutcome },
	): Promise<boolean>;
	readQuestion(question: DecisionQuestionId): Promise<CorpusEntryV1[]>;
	getStats(): Promise<DecisionCorpusStats>;
	exportToFile(mode: DecisionCorpusExportMode, destPath: string): Promise<DecisionCorpusExportResult>;
	clear(): Promise<DecisionCorpusClearResult>;
}

async function readAllCorpusEntries(dir: string): Promise<{ entries: CorpusEntryV1[]; files: string[] }> {
	let names: string[];
	try {
		names = (await readdir(dir))
			.filter((n) => n.endsWith(".jsonl") && isDecisionQuestionId(n.slice(0, -".jsonl".length)))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { entries: [], files: [] };
		throw error;
	}
	const entries: CorpusEntryV1[] = [];
	const files: string[] = [];
	for (const name of names) {
		const full = join(dir, name);
		files.push(full);
		entries.push(...(await readQuestionEntries(full)));
	}
	return { entries, files };
}

function summarizeCorpusStats(entries: readonly CorpusEntryV1[]): DecisionCorpusStats {
	const byQuestion: Record<string, number> = {};
	let withTeacher = 0;
	let withOutcome = 0;
	for (const entry of entries) {
		byQuestion[entry.question] = (byQuestion[entry.question] ?? 0) + 1;
		if (entry.teacher) withTeacher += 1;
		if (entry.outcome) withOutcome += 1;
	}
	return { total: entries.length, withTeacher, withOutcome, byQuestion };
}

async function appendEntryToFile(
	file: string,
	entry: CorpusEntryV1,
	maxLines: number,
	lineCounts: Map<string, number>,
): Promise<CorpusEntryV1> {
	const clean = sanitizeEntry(entry);
	const cached = lineCounts.get(file);
	let existing: CorpusEntryV1[] | undefined;
	let needsLeadingNewline = false;
	let current = cached;
	if (current === undefined) {
		const raw = await readQuestionRaw(file);
		existing = parseCorpusJsonl(raw);
		current = existing.length;
		needsLeadingNewline = raw.length > 0 && !raw.endsWith("\n");
	}
	if (current + 1 <= maxLines) {
		await ensureSecureDir(dirname(file));
		const line = `${needsLeadingNewline ? "\n" : ""}${JSON.stringify(clean)}\n`;
		await appendFile(file, line, { encoding: "utf8", mode: FILE_MODE });
		if (cached === undefined) await chmod(file, FILE_MODE);
		lineCounts.set(file, current + 1);
		return clean;
	}
	const all = existing ?? (await readQuestionEntries(file));
	all.push(clean);
	await writeQuestionEntries(file, all, maxLines);
	lineCounts.set(file, Math.min(all.length, maxLines));
	return clean;
}

async function patchEntryInFile(
	file: string,
	traceId: string,
	patch: { teacher?: CorpusTeacherJudgment; outcome?: CorpusOutcome },
	maxLines: number,
	lineCounts: Map<string, number>,
): Promise<boolean> {
	const existing = await readQuestionEntries(file);
	const idx = existing.findIndex((item) => item.traceId === traceId);
	const target = idx >= 0 ? existing[idx] : undefined;
	if (!target) return false;
	const mergedOutcome =
		patch.outcome !== undefined
			? sanitizeOutcome(target.outcome ? { ...target.outcome, ...patch.outcome } : patch.outcome)
			: target.outcome;
	existing[idx] = {
		...target,
		...(patch.teacher !== undefined ? { teacher: sanitizeTeacher(patch.teacher) } : {}),
		outcome: mergedOutcome,
	};
	await writeQuestionEntries(file, existing, maxLines);
	lineCounts.set(file, Math.min(existing.length, maxLines));
	return true;
}

function createStoreLocker() {
	const queues = new Map<string, Promise<unknown>>();
	let barrier: Promise<unknown> = Promise.resolve();
	const onQuestion = <T>(key: string, work: () => Promise<T>): Promise<T> => {
		const next = Promise.all([barrier, queues.get(key) ?? Promise.resolve()]).then(work, work);
		queues.set(
			key,
			next.catch(() => undefined),
		);
		return next;
	};
	const onAll = <T>(work: () => Promise<T>): Promise<T> => {
		const next = Promise.all([barrier, ...queues.values()]).then(work, work);
		barrier = next.catch(() => undefined);
		return next;
	};
	return { onQuestion, onAll };
}

/** Local 0600 scrubbed JSONL corpus store under `~/.pi/agent/drone/decision-corpus/<question>.jsonl`. */
export function createDecisionCorpusStore(
	agentDir: () => string,
	maxLinesPerQuestion = CORPUS_MAX_LINES_PER_QUESTION,
): DecisionCorpusStore {
	const corpusDir = () => join(droneDir(agentDir()), CORPUS_DIR_NAME);
	const filePathFor = (question: DecisionQuestionId) =>
		join(corpusDir(), `${assertQuestionId(question)}.jsonl`);
	const lock = createStoreLocker();
	const lineCounts = new Map<string, number>();
	return {
		corpusDir,
		filePathFor,
		append: (entry) => {
			const q = assertQuestionId(entry.question);
			return lock.onQuestion(q, () =>
				appendEntryToFile(filePathFor(q), entry, maxLinesPerQuestion, lineCounts),
			);
		},
		patchByTraceId: (question, traceId, patch) => {
			const q = assertQuestionId(question);
			return lock.onQuestion(q, () =>
				patchEntryInFile(filePathFor(q), traceId, patch, maxLinesPerQuestion, lineCounts),
			);
		},
		readQuestion: (question) => {
			const q = assertQuestionId(question);
			return lock.onQuestion(q, () => readQuestionEntries(filePathFor(q)));
		},
		getStats: () =>
			lock.onAll(async () => summarizeCorpusStats((await readAllCorpusEntries(corpusDir())).entries)),
		exportToFile: (mode, destPath) =>
			lock.onAll(async () => {
				const { entries } = await readAllCorpusEntries(corpusDir());
				const selected = mode === "clean-open" ? filterCleanOpenEntries(entries) : entries;
				const body = selected.length > 0 ? `${selected.map((e) => JSON.stringify(e)).join("\n")}\n` : "";
				await writeSecureFile(destPath, body, false);
				return { canceled: false, path: destPath, count: selected.length, mode };
			}),
		clear: () =>
			lock.onAll(async () => {
				const { entries, files } = await readAllCorpusEntries(corpusDir());
				await Promise.all(files.map((file) => rm(file, { force: true })));
				lineCounts.clear();
				return { cleared: entries.length };
			}),
	};
}
