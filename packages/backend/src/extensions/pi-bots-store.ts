import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { BundledExtensionPackage } from "./bundled";

/**
 * Typed mirror of `@gyoungwe/pi-bots/store` (Pi-free read-only subpath).
 * The package itself owns the schema; Drone loads `dist/store.mjs` dynamically
 * from the staged/bundled package root, never importing from `node_modules`.
 */
export type PiBotsPermission = "ask" | "full";
export type PiBotsMemoryLayer = "project" | "global";
export type PiBotsMemoryAccessLevel = "off" | "read" | "readwrite";
export type PiBotsMemoryAccess = Partial<Record<PiBotsMemoryLayer, PiBotsMemoryAccessLevel>>;
export type PiBotsSourceKind = "project" | "user" | "bundled";

export interface PiBotsScheduleEntry {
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

export interface PiBotsHandoffBrief {
	goal: string;
	scope: string;
	acceptance: string;
	verify: string;
	report: string;
}

export type PiBotsHandoffVerdict = "pass" | "issue" | "blocked";

export interface PiBotsEvidencePointer {
	path: string;
	lineStart?: number;
	lineEnd?: number;
	quote?: string;
	note?: string;
}

export interface PiBotsHandoffFinding {
	message: string;
	evidence: PiBotsEvidencePointer[];
}

export type PiBotsCandidateStatus = "pending" | "adopted" | "rejected";

export interface PiBotsHandoffCandidate {
	id: string;
	kind: string;
	title: string;
	summary: string;
	payload?: Record<string, unknown>;
	evidence?: PiBotsEvidencePointer[];
	status: PiBotsCandidateStatus;
	decisionNote?: string;
}

export interface PiBotsReviewedFileDigest {
	path: string;
	sha256: string;
}

export type PiBotsHandoffStepStatus = "done" | "skipped" | "blocked";

export interface PiBotsHandoffStep {
	n: number;
	status: PiBotsHandoffStepStatus;
	note?: string;
}

export interface PiBotsHandoffStepsSummary {
	reported: number;
	done: number;
	skipped: number;
	blocked: number;
	expected?: number;
	missingSteps?: number[];
	incomplete: boolean;
	incompleteReason?: string;
}

export interface PiBotsHandoffRecord {
	v: 1;
	id: string;
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	botId: string;
	itemId?: string;
	isReview: boolean;
	bundledReview: boolean;
	verdict: PiBotsHandoffVerdict;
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
	createdAt: string;
}

export type PiBotsRunStatus = "running" | "completed" | "failed" | "aborted";

export interface PiBotsRunRecord {
	v: 1;
	runId: string;
	rootRunId: string;
	parentRunId?: string;
	sessionId: string;
	parentSessionId?: string;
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

export type PiBotsItemStatus = "in_progress" | "waiting" | "needs_you" | "done" | "cancelled";

export interface PiBotsItemAsk {
	id: string;
	question: string;
	options?: string[];
	recommended?: number;
	answer?: string;
	answeredAt?: string;
}

export interface PiBotsItemComment {
	id: string;
	author: string;
	text: string;
	createdAt: string;
}

export interface PiBotsItemRecord {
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

export type PiBotsWaitStatus = "armed" | "fired" | "expired" | "cancelled";

export interface PiBotsWaitRecord {
	id: string;
	itemId?: string;
	botId: string;
	projectId?: string;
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

export interface PiBotsStorePaths {
	agentDir: string;
	dataDir: string;
	handoffsDir: string;
	runsFile: string;
	itemsFile: string;
	waitsFile: string;
	userAgentsDir: string;
}

export interface PiBotsRosterOptions {
	cwd?: string;
	projectTrusted?: boolean;
	agentDir?: string;
	bundledDirs?: readonly { dir: string; protectedIds?: readonly string[] }[];
	verifyBundled?: (bot: PiBotsDefinition) => { ok: boolean; error?: string };
}

export interface PiBotsHandoffFilter {
	runId?: string;
	rootRunId?: string;
	botId?: string;
	isReview?: boolean;
	verdict?: PiBotsHandoffVerdict;
	limit?: number;
}

export interface PiBotsRunFilter {
	rootRunId?: string;
	parentRunId?: string;
	parentSessionId?: string;
	to?: string;
	status?: PiBotsRunStatus;
	limit?: number;
}

export interface PiBotsItemFilter {
	projectId?: string;
	status?: PiBotsItemStatus | readonly PiBotsItemStatus[];
	limit?: number;
}

export interface PiBotsWaitFilter {
	botId?: string;
	projectId?: string;
	itemId?: string;
	status?: PiBotsWaitStatus;
	eventTopic?: PiBotsWaitEventTopic;
}

export interface PiBotsStoreLibrary {
	readonly BOT_PROPOSAL_CUSTOM_TYPE: string;
	readBotRoster(options?: PiBotsRosterOptions): PiBotsDefinition[];
	findBotInRoster(roster: readonly PiBotsDefinition[], nameOrId: string): PiBotsDefinition | undefined;
	readHandoff(id: string, agentDir?: string): PiBotsHandoffRecord | undefined;
	listHandoffs(filter?: PiBotsHandoffFilter, agentDir?: string): PiBotsHandoffRecord[];
	findLatestReviewHandoff(
		options?: { rootRunId?: string; files?: readonly string[] },
		agentDir?: string,
	): PiBotsHandoffRecord | undefined;
	verifyHandoffFiles(handoff: PiBotsHandoffRecord): { unchanged: boolean; changedFiles: string[] };
	listRunRecords(filter?: PiBotsRunFilter, agentDir?: string): PiBotsRunRecord[];
	readRunRecord(runId: string, agentDir?: string): PiBotsRunRecord | undefined;
	readItems(filter?: PiBotsItemFilter, agentDir?: string): PiBotsItemRecord[];
	readItem(id: string, agentDir?: string): PiBotsItemRecord | undefined;
	readWaits(filter?: PiBotsWaitFilter, agentDir?: string): PiBotsWaitRecord[];
	readWait(id: string, agentDir?: string): PiBotsWaitRecord | undefined;
	listArmedWaits(agentDir?: string): PiBotsWaitRecord[];
	matchWaitFilter(filter: Record<string, string> | undefined, payload: Record<string, unknown>): boolean;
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
	return (await import(pathToFileURL(join(pkg.root, entry)).href)) as PiBotsStoreLibrary;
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
