import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	DecisionCorpusClearResult,
	DecisionCorpusExportMode,
	DecisionCorpusExportResult,
	DecisionCorpusStats,
	DecisionFallbackReason,
} from "@drone/shared";
import { redactRecall } from "@gyoungwe/drone-harness/recall";
import { droneDir } from "../storage/drone-dir";
import {
	DECISION_QUESTIONS,
	type DecisionQuestionId,
	type DecisionValue,
	isDecisionQuestionId,
} from "./questions";
import { scrubCommand } from "./scrub";

export const CORPUS_DIR_NAME = "decision-corpus";
export const CORPUS_MAX_LINES_PER_QUESTION = 5_000;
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
	readonly citedCandidates?: readonly string[];
	readonly userAction?: "accepted" | "edited" | "rejected" | "overridden" | "ignored" | null;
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
export function sanitizeCorpusInput(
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

function sanitizeTeacher(teacher: CorpusTeacherJudgment | null): CorpusTeacherJudgment | null {
	if (!teacher) return null;
	return {
		model: doubleScrubText(teacher.model, 120),
		trigger: teacher.trigger,
		licenseTier: teacher.licenseTier,
		expected: { ...teacher.expected },
		rationale: doubleScrubText(teacher.rationale, TEACHER_RATIONALE_MAX_CHARS),
	};
}

function sanitizeOutcome(outcome: CorpusOutcome | null): CorpusOutcome | null {
	if (!outcome) return null;
	return {
		licenseTier: "user-outcome",
		...(outcome.calledKnowledgeSearch !== undefined
			? { calledKnowledgeSearch: outcome.calledKnowledgeSearch }
			: {}),
		...(outcome.calledHarnessRecall !== undefined
			? { calledHarnessRecall: outcome.calledHarnessRecall }
			: {}),
		...(outcome.citedCandidates
			? { citedCandidates: outcome.citedCandidates.slice(0, 12).map((item) => doubleScrubText(item, 160)) }
			: {}),
		...(outcome.userAction !== undefined ? { userAction: outcome.userAction } : {}),
		...(outcome.expected ? { expected: { ...outcome.expected } } : {}),
	};
}

function sanitizeEntry(entry: CorpusEntryV1): CorpusEntryV1 {
	return {
		v: 1,
		traceId: doubleScrubText(entry.traceId, 80),
		t: entry.t,
		question: entry.question,
		input: sanitizeCorpusInput(entry.question, entry.input),
		jev: {
			model: doubleScrubText(entry.jev.model, 120),
			source: entry.jev.source,
			...(entry.jev.reason ? { reason: entry.jev.reason } : {}),
			verdicts: entry.jev.verdicts,
		},
		teacher: sanitizeTeacher(entry.teacher),
		outcome: sanitizeOutcome(entry.outcome),
	};
}

async function ensureSecureDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: DIR_MODE });
	await chmod(dir, DIR_MODE);
}

async function writeSecureFile(filePath: string, content: string): Promise<void> {
	await ensureSecureDir(dirname(filePath));
	const tempPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
	await writeFile(tempPath, content, { encoding: "utf8", mode: FILE_MODE });
	await chmod(tempPath, FILE_MODE);
	await rename(tempPath, filePath);
	await chmod(filePath, FILE_MODE);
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

async function readQuestionEntries(filePath: string): Promise<CorpusEntryV1[]> {
	try {
		return parseCorpusJsonl(await readFile(filePath, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
		throw error;
	}
}

async function writeQuestionEntries(filePath: string, entries: readonly CorpusEntryV1[]): Promise<void> {
	const bounded = entries.slice(-CORPUS_MAX_LINES_PER_QUESTION);
	const body = bounded.length > 0 ? `${bounded.map((e) => JSON.stringify(e)).join("\n")}\n` : "";
	await writeSecureFile(filePath, body);
}

function isCleanOpenEntry(entry: CorpusEntryV1): boolean {
	if (entry.teacher?.licenseTier === "closed-api") {
		return entry.outcome !== null;
	}
	return true;
}

function stripClosedTeacher(entry: CorpusEntryV1): CorpusEntryV1 {
	if (entry.teacher?.licenseTier === "closed-api") {
		return { ...entry, teacher: null };
	}
	return entry;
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
		names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl")).sort();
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
): Promise<CorpusEntryV1> {
	const clean = sanitizeEntry(entry);
	const existing = await readQuestionEntries(file);
	existing.push(clean);
	await writeQuestionEntries(file, existing.slice(-maxLines));
	return clean;
}

async function patchEntryInFile(
	file: string,
	traceId: string,
	patch: { teacher?: CorpusTeacherJudgment; outcome?: CorpusOutcome },
): Promise<boolean> {
	const existing = await readQuestionEntries(file);
	const idx = existing.findIndex((item) => item.traceId === traceId);
	const target = idx >= 0 ? existing[idx] : undefined;
	if (!target) return false;
	existing[idx] = {
		...target,
		...(patch.teacher !== undefined ? { teacher: sanitizeTeacher(patch.teacher) } : {}),
		...(patch.outcome !== undefined ? { outcome: sanitizeOutcome(patch.outcome) } : {}),
	};
	await writeQuestionEntries(file, existing);
	return true;
}

/** Local 0600 scrubbed JSONL corpus store under `~/.pi/agent/drone/decision-corpus/<question>.jsonl`. */
export function createDecisionCorpusStore(
	agentDir: () => string,
	maxLinesPerQuestion = CORPUS_MAX_LINES_PER_QUESTION,
): DecisionCorpusStore {
	const corpusDir = () => join(droneDir(agentDir()), CORPUS_DIR_NAME);
	const filePathFor = (question: DecisionQuestionId) => join(corpusDir(), `${question}.jsonl`);
	const queues = new Map<string, Promise<unknown>>();
	const serialize = <T>(key: string, work: () => Promise<T>): Promise<T> => {
		const next = (queues.get(key) ?? Promise.resolve()).then(work, work);
		queues.set(
			key,
			next.catch(() => undefined),
		);
		return next;
	};
	return {
		corpusDir,
		filePathFor,
		append: (entry) =>
			serialize(entry.question, () =>
				appendEntryToFile(filePathFor(entry.question), entry, maxLinesPerQuestion),
			),
		patchByTraceId: (question, traceId, patch) =>
			serialize(question, () => patchEntryInFile(filePathFor(question), traceId, patch)),
		readQuestion: (question) => readQuestionEntries(filePathFor(question)),
		getStats: async () => summarizeCorpusStats((await readAllCorpusEntries(corpusDir())).entries),
		exportToFile: async (mode, destPath) => {
			const { entries } = await readAllCorpusEntries(corpusDir());
			const selected =
				mode === "clean-open" ? entries.filter(isCleanOpenEntry).map(stripClosedTeacher) : entries;
			const body = selected.length > 0 ? `${selected.map((e) => JSON.stringify(e)).join("\n")}\n` : "";
			await writeSecureFile(destPath, body);
			return { canceled: false, path: destPath, count: selected.length, mode };
		},
		clear: async () => {
			const { entries, files } = await readAllCorpusEntries(corpusDir());
			await Promise.all(files.map((file) => rm(file, { force: true })));
			return { cleared: entries.length };
		},
	};
}
