import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { BundledExtensionPackage } from "./bundled";

/**
 * Typed mirror of `@gyoungwe/pi-bots/store` (Pi-free subpath).
 * The package itself owns the schema; Drone loads `dist/store.mjs` dynamically
 * from the staged/bundled package root, never importing from `node_modules`.
 */
type PiBotsPermission = "ask" | "full";
type PiBotsMemoryLayer = "project" | "global";
type PiBotsMemoryAccessLevel = "off" | "read" | "readwrite";
type PiBotsMemoryAccess = Partial<Record<PiBotsMemoryLayer, PiBotsMemoryAccessLevel>>;
type PiBotsSourceKind = "project" | "user" | "bundled";

interface PiBotsScheduleEntry {
	cron?: string;
	prompt?: string;
	enabled?: boolean;
	[key: string]: unknown;
}

export interface PiBotsDefinition {
	id: string;
	idDerived: boolean;
	name: string;
	description: string;
	tools: string[];
	model?: string;
	skills: string[];
	extensions: string[];
	/** Host-only metadata attached after bundled verification (T913). */
	baseSkills?: string[];
	baseExtensions?: string[];
	baseMcpServers?: string[];
	autoSkills?: string[];
	hasCapabilityOverrides?: boolean;
	removedSkills?: string[];
	removedExtensions?: string[];
	removedMcpServers?: string[];
	mcpServers?: string[];
	memory?: PiBotsMemoryLayer;
	memoryAccess: PiBotsMemoryAccess;
	permission: PiBotsPermission;
	calls: "*" | string[];
	avatar?: string;
	schedule: PiBotsScheduleEntry[];
	enabled: boolean;
	prompt: string;
	sourceKind: PiBotsSourceKind;
	sourcePath: string;
	sha256: string;
	bundled: boolean;
	bundledVerified: boolean;
	verificationError?: string;
}

interface PiBotsHandoffBrief {
	goal: string;
	scope: string;
	acceptance: string;
	verify: string;
	report: string;
}

type PiBotsHandoffVerdict = "pass" | "issue" | "blocked";
const outcomes = ["succeeded", "blocked", "failed", "cancelled", "stopped_without_report"] as const;
type PiBotsHandoffOutcome = (typeof outcomes)[number];

interface PiBotsEvidencePointer {
	path: string;
	lineStart?: number;
	lineEnd?: number;
	quote?: string;
	note?: string;
}

interface PiBotsHandoffFinding {
	message: string;
	evidence: PiBotsEvidencePointer[];
}

type PiBotsCandidateStatus = "pending" | "adopted" | "rejected";

interface PiBotsHandoffCandidate {
	id: string;
	kind: string;
	title: string;
	summary: string;
	payload?: Record<string, unknown>;
	evidence?: PiBotsEvidencePointer[];
	status: PiBotsCandidateStatus;
	decisionNote?: string;
}

interface PiBotsReviewedFileDigest {
	path: string;
	sha256: string;
}

type PiBotsHandoffStepStatus = "done" | "skipped" | "blocked";

interface PiBotsHandoffStep {
	n: number;
	status: PiBotsHandoffStepStatus;
	note?: string;
}

interface PiBotsHandoffStepsSummary {
	reported: number;
	done: number;
	skipped: number;
	blocked: number;
	expected?: number;
	missingSteps?: number[];
	incomplete: boolean;
	incompleteReason?: string;
}

export type PiBotsHandoffRecord = (
	| { v: 1; outcome?: PiBotsHandoffOutcome }
	| { v: 2; outcome: PiBotsHandoffOutcome }
) & {
	id: string;
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	botId: string;
	itemId?: string;
	isReview: boolean;
	bundledReview: boolean;
	verdict: PiBotsHandoffVerdict;
	scientificVerdict?: "signal_detected" | "no_signal_detected" | "not_tested" | "not_applicable";
	reportSource?: "child" | "system";
	artifacts?: { path: string; kind?: string; summary?: string }[];
	checksRun?: { name: string; status: "passed" | "failed" | "skipped"; summary?: string }[];
	reportPath?: string;
	openQuestions?: string[];
	blockingReason?: string;
	nextAction?: string;
	tokenUsage?: number;
	elapsedMs?: number;
	stepCount?: number;
	sessionId?: string;
	dispatchId?: string;
	lastOutput?: string;
	summary: string;
	evidence: PiBotsEvidencePointer[];
	findings: PiBotsHandoffFinding[];
	droppedWithoutEvidence: number;
	candidates: PiBotsHandoffCandidate[];
	reviewedFiles: PiBotsReviewedFileDigest[];
	steps?: PiBotsHandoffStep[];
	stepsSummary?: PiBotsHandoffStepsSummary;
	signed: boolean;
	signature?: string;
	signatureKeyId?: string;
	signatureVersion?: 1;
	createdAt: string;
};

type PiBotsRunStatus = "running" | "completed" | "failed" | "aborted";
type PiBotsRunState = "queued" | "running" | "needs_input" | "paused" | "finished" | "cancelled";

export interface PiBotsRunRecord {
	v: 1;
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	batchId?: string;
	batchRootRunId?: string;
	batchSize?: number;
	sessionId: string;
	parentSessionId?: string;
	state: PiBotsRunState | "stalled" | "parked";
	activitySeq?: number;
	tainted?: boolean;
	trustTier?: "internal" | "curated_api" | "untrusted";
	taintSources?: string[];
	revision: number;
	dispatchId?: string;
	sessionFile?: string;
	outcome?: PiBotsHandoffOutcome;
	lastActivityAt?: string;
	activeToolCall?: { toolCallId: string; toolName: string; startedAt: string };
	stalledSince?: string;
	nudgeCount?: number;
	stepCount?: number;
	from: string;
	to: string;
	depth: number;
	round: number;
	status: PiBotsRunStatus;
	verdict?: PiBotsHandoffVerdict;
	handoffId?: string;
	cwd: string;
	task: string;
	brief?: PiBotsHandoffBrief;
	source?: "interactive" | "channel" | "schedule";
	summary?: string;
	tokenUsage: number;
	startedAt: string;
	finishedAt?: string;
}

type PiBotsItemStatus = "in_progress" | "waiting" | "needs_you" | "done" | "cancelled";

interface PiBotsItemAsk {
	id: string;
	question: string;
	options?: string[];
	recommended?: number;
	answer?: string;
	answeredAt?: string;
}

interface PiBotsItemComment {
	id: string;
	author: string;
	text: string;
	createdAt: string;
}

interface PiBotsItemRecord {
	id: string;
	projectId: string;
	title: string;
	doneMeans: string;
	description?: string;
	status: PiBotsItemStatus;
	waitingOn?: string;
	asks: PiBotsItemAsk[];
	comments: PiBotsItemComment[];
	linkedSessions: string[];
	linkedRuns: string[];
	linkedHandoffs: string[];
	linkedArtifacts: string[];
	version: number;
	createdAt: string;
	updatedAt: string;
}

export type PiBotsWaitEventTopic =
	| "compute.job_finished"
	| "handoff.completed"
	| "zotero.item_added"
	| "knowledge.changed";

type PiBotsWaitStatus = "armed" | "fired" | "expired" | "cancelled";

export interface PiBotsWaitRecord {
	id: string;
	itemId?: string;
	botId: string;
	projectId?: string;
	projectDir?: string;
	eventTopic?: PiBotsWaitEventTopic;
	matchFilter?: Record<string, string>;
	deadlineAt?: string;
	prompt: string;
	once: true;
	status: PiBotsWaitStatus;
	createdAt: string;
	firedAt?: string;
	firedReason?: string;
}

interface PiBotsStorePaths {
	agentDir: string;
	dataDir: string;
	handoffsDir: string;
	runsFile: string;
	itemsFile: string;
	waitsFile: string;
	userAgentsDir: string;
}

interface PiBotsRosterOptions {
	cwd: string;
	projectTrusted: boolean;
	agentDir?: string;
	extraBundledDirs?: string[];
	protectedIds?: string[];
}

interface PiBotsHandoffFilter {
	runId?: string;
	rootRunId?: string;
	botId?: string;
	isReview?: boolean;
	verdict?: PiBotsHandoffVerdict;
	limit?: number;
}

interface PiBotsRunFilter {
	rootRunId?: string;
	parentRunId?: string;
	parentSessionId?: string;
	to?: string;
	status?: PiBotsRunStatus;
	limit?: number;
}

interface PiBotsItemFilter {
	projectId?: string;
	status?: PiBotsItemStatus | readonly PiBotsItemStatus[];
	limit?: number;
}

interface PiBotsWaitFilter {
	botId?: string;
	projectId?: string;
	projectDir?: string;
	itemId?: string;
	status?: PiBotsWaitStatus;
	eventTopic?: PiBotsWaitEventTopic;
}

export interface PiBotsStoreLibrary {
	closeOrDeleteItem?(
		itemId: string,
		agentDir?: string,
	): { found: boolean; item: import("@drone/shared").ItemRecord | null };
	cancelArmedWaitsForItem?(itemId: string, agentDir?: string): string[];
	fireWaitNow?(waitId: string, reason?: string, agentDir?: string): import("@drone/shared").WaitRecord | null;
	readonly BOT_PROPOSAL_CUSTOM_TYPE: string;
	readBotRoster(options?: PiBotsRosterOptions): PiBotsDefinition[];
	findBotInRoster(roster: readonly PiBotsDefinition[], nameOrId: string): PiBotsDefinition | undefined;
	readHandoff(id: string, agentDir?: string): PiBotsHandoffRecord | undefined;
	listHandoffs(filter?: PiBotsHandoffFilter, agentDir?: string): PiBotsHandoffRecord[];
	findLatestReviewHandoff(
		query?: { filePath?: string; runId?: string },
		agentDir?: string,
	): PiBotsHandoffRecord | undefined;
	verifyHandoffFiles(handoff: PiBotsHandoffRecord): { filesUnchanged: boolean; changedFiles: string[] };
	listRunRecords(filter?: PiBotsRunFilter, agentDir?: string): PiBotsRunRecord[];
	readRunRecord(runId: string, agentDir?: string): PiBotsRunRecord | undefined;
	readItems(filter?: PiBotsItemFilter, agentDir?: string): PiBotsItemRecord[];
	readItem(id: string, agentDir?: string): PiBotsItemRecord | undefined;
	readWaits(filter?: PiBotsWaitFilter, agentDir?: string): PiBotsWaitRecord[];
	readWait(id: string, agentDir?: string): PiBotsWaitRecord | undefined;
	listArmedWaits(agentDir?: string): PiBotsWaitRecord[];
	matchWaitFilter(wait: PiBotsWaitRecord, payload: Record<string, unknown>): boolean;
	getPiBotsPaths(agentDir?: string): PiBotsStorePaths;
	parseBotMarkdown(
		raw: string,
		meta: { sourceKind: PiBotsSourceKind; sourcePath: string; bundled?: boolean },
	): PiBotsDefinition;
	sha256Text(text: string): string;
}

async function importStore(pkg: BundledExtensionPackage): Promise<PiBotsStoreLibrary> {
	const manifest = JSON.parse(await readFile(join(pkg.root, "package.json"), "utf8")) as {
		exports?: { "./store"?: { import?: string; default?: string } };
	};
	const entry = manifest.exports?.["./store"]?.import ?? manifest.exports?.["./store"]?.default;
	if (!entry) throw new Error("pi-bots has no ./store export");
	const store = (await import(pathToFileURL(join(pkg.root, entry)).href)) as PiBotsStoreLibrary;
	const valid = (record: PiBotsHandoffRecord | undefined): record is PiBotsHandoffRecord =>
		record?.v === 1 || (record?.v === 2 && outcomes.includes(record.outcome));
	const checked = (record: PiBotsHandoffRecord | undefined) => (valid(record) ? record : undefined);
	return {
		...store,
		readHandoff: (...args) => checked(store.readHandoff(...args)),
		listHandoffs: (...args) => store.listHandoffs(...args).filter(valid),
		findLatestReviewHandoff: (...args) => checked(store.findLatestReviewHandoff(...args)),
	};
}

/** Anything that hands out the pi-bots store library (the loader below, or a test double). */
export interface PiBotsStoreSource {
	store(): Promise<PiBotsStoreLibrary>;
}

/** Loads the bundled pi-bots read-only store once; never an extension entry. */
export class PiBotsStoreLoader implements PiBotsStoreSource {
	private library: Promise<PiBotsStoreLibrary> | undefined;

	constructor(private readonly piBots: () => BundledExtensionPackage | undefined) {}

	store(): Promise<PiBotsStoreLibrary> {
		if (this.library) return this.library;
		const pkg = this.piBots();
		if (!pkg) return Promise.reject(new Error("pi-bots is not bundled"));
		this.library = importStore(pkg);
		return this.library;
	}
}
