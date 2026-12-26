import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PiBotsHandoffRecord, PiBotsRunRecord } from "./pi-bots-store";

export type PiBotsBatchFlushReason = "all_settled" | "needs_input" | "blocked" | "failed" | "timeout";

export interface PiBotsBatchMemberSnapshot {
	readonly runId: string;
	readonly dispatchId?: string;
	readonly sessionId?: string;
	readonly botId: string;
	readonly state: string;
	readonly status: string;
	readonly outcome?: string;
	readonly verdict?: string;
	readonly handoffId?: string;
	readonly reportPath?: string;
	readonly blockingReason?: string;
	readonly summary?: string;
	readonly trustTier?: "internal" | "curated_api" | "untrusted";
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
}

export interface PiBotsBatchWakeupDetails {
	readonly v: 1;
	readonly key: string;
	readonly kind: "single" | "batch";
	readonly runId?: string;
	readonly batchId?: string;
	readonly reason?: PiBotsBatchFlushReason;
	readonly outcome?: string;
	readonly botName?: string;
	readonly settledCount?: number;
	readonly expectedCount?: number;
	readonly runningCount?: number;
	readonly flushSeq?: number;
}

export interface PiBotsBatchProtocolBridge {
	readonly BATCH_FLUSH_REASONS: readonly PiBotsBatchFlushReason[];
	isBatchFlushReason(value: unknown): value is PiBotsBatchFlushReason;
	isTerminalBatchState(state: string): boolean;
	isNeedsInputBatchMember(member: Pick<PiBotsBatchMemberSnapshot, "state">): boolean;
	isBlockedBatchMember(member: Pick<PiBotsBatchMemberSnapshot, "state" | "status" | "outcome">): boolean;
	isFailedBatchMember(member: Pick<PiBotsBatchMemberSnapshot, "status" | "outcome">): boolean;
	resolveBatchFlushReason(
		members: readonly PiBotsBatchMemberSnapshot[],
		options?: { timedOut?: boolean },
	): PiBotsBatchFlushReason;
	formatBatchWakeupKey(batchId: string, flushSeq: number, reason: PiBotsBatchFlushReason): string;
	formatBatchSummaryHeader(input: {
		batchId: string;
		reason: PiBotsBatchFlushReason;
		settledCount: number;
		totalCount: number;
		runningCount: number;
	}): string;
	formatBatchMemberLine(member: PiBotsBatchMemberSnapshot): string;
	formatBatchSummary(input: {
		batchId: string;
		reason: PiBotsBatchFlushReason;
		members: readonly PiBotsBatchMemberSnapshot[];
		settledCount: number;
		totalCount?: number;
		runningCount: number;
	}): string;
	buildBatchMemberSnapshot(
		outcome: Record<string, unknown>,
		fallbackBotId: string,
		slotIndex: number,
	): PiBotsBatchMemberSnapshot;
	buildBatchWakeupDetails(input: {
		batchId: string;
		flushSeq: number;
		reason: PiBotsBatchFlushReason;
		settledCount: number;
		totalCount: number;
		runningCount: number;
	}): PiBotsBatchWakeupDetails;
}

export interface PiBotsStoreReadDiagnostic {
	readonly code: "file_too_large" | "unsafe_path" | "read_failed";
	readonly filePath: string;
	readonly sizeBytes?: number;
	readonly maxBytes: number;
	readonly message: string;
}

export interface PiBotsProjectedPlanBoard {
	readonly planId: string;
	readonly swarmId?: string;
	readonly title: string;
	readonly projectDir?: string;
	readonly projectName?: string;
	readonly sessionId?: string;
	readonly status: "active" | "completed" | "blocked" | "failed";
	readonly storageBackend: "sqlite" | "jsonl";
	readonly rootBudgetUsed: number;
	readonly rootBudgetLimit: number;
	readonly tickets: readonly Record<string, unknown>[];
	readonly members: readonly Record<string, unknown>[];
	readonly boardPosts: readonly Record<string, unknown>[];
	readonly redactedBoardPostCount: number;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface PiBotsPlanOverviewItem {
	readonly planId: string;
	readonly title: string;
	readonly projectDir?: string;
	readonly projectName?: string;
	readonly sessionId?: string;
	readonly status: "active" | "completed" | "blocked" | "failed";
	readonly storageBackend: "sqlite" | "jsonl";
	readonly ticketCount: number;
	readonly memberCount: number;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface PiBotsPlanProjectGroup {
	readonly projectDir: string;
	readonly projectName: string;
	readonly updatedAt: string;
	readonly planCount: number;
	readonly plans: readonly PiBotsPlanOverviewItem[];
}

export interface PiBotsIsolatedBlindSessionsResult {
	readonly ok: boolean;
	readonly storageBackend?: "sqlite" | "jsonl";
	readonly sessionIds: ReadonlySet<string>;
	readonly isolatedPlanIds: ReadonlySet<string>;
	readonly isolatedTicketIdsByPlan: ReadonlyMap<string, ReadonlySet<string>>;
	readonly isolatedAssigneeKeysByPlan: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface PiBotsStoreBridge {
	readGroupedPlansOverview(
		agentDir?: string,
		options?: {
			projectDir?: string;
			status?: "active" | "completed" | "blocked" | "failed";
			planId?: string;
		},
	): { readonly ok: boolean; readonly groups: readonly PiBotsPlanProjectGroup[] };
	listPlanBoardProjections(
		agentDir?: string,
		options?: {
			projectDir?: string;
			status?: "active" | "completed" | "blocked" | "failed";
			planId?: string;
			authorizedViewerId?: string;
			maxBoardPosts?: number;
		},
	): { readonly ok: boolean; readonly plans: readonly PiBotsProjectedPlanBoard[] };
	readPlanBoardProjection(
		agentDir: string | undefined,
		planId: string,
		options?: { expectedProjectDir?: string; authorizedViewerId?: string; maxBoardPosts?: number },
	): {
		readonly ok: boolean;
		readonly plan: PiBotsProjectedPlanBoard | null;
		readonly projectMismatch?: boolean;
	};
	readIsolatedBlindSessions(
		agentDir?: string,
		options?: { projectDir?: string; planIds?: readonly string[] },
	): PiBotsIsolatedBlindSessionsResult;
	readRunsLedger(
		agentDir?: string,
		options?: {
			maxBytes?: number;
			includeIsolated?: boolean;
			sessionIds?: ReadonlySet<string>;
			parentSessionId?: string;
			projectDir?: string;
		},
	): {
		readonly ok: boolean;
		readonly runs: readonly (PiBotsRunRecord & Record<string, unknown>)[];
		readonly diagnostics: readonly PiBotsStoreReadDiagnostic[];
	};
	readHandoffLedgerEntry(
		agentDir: string | undefined,
		handoffId: string,
		options?: { maxBytes?: number; includeIsolated?: boolean; expectedRunId?: string },
	): {
		readonly ok: boolean;
		readonly handoff?: PiBotsHandoffRecord & Record<string, unknown>;
		readonly isolated?: boolean;
		readonly diagnostics: readonly PiBotsStoreReadDiagnostic[];
	};
	readHandoffsLedger(
		agentDir?: string,
		options?: {
			maxBytesPerFile?: number;
			includeIsolated?: boolean;
			runId?: string;
			botId?: string;
			isReview?: boolean;
		},
	): {
		readonly ok: boolean;
		readonly handoffs: readonly (PiBotsHandoffRecord & Record<string, unknown>)[];
		readonly diagnostics: readonly PiBotsStoreReadDiagnostic[];
	};
	readMessagesLedger(
		agentDir?: string,
		options?: {
			maxBytes?: number;
			includeIsolated?: boolean;
			kind?: string;
			from?: string;
			to?: string;
			runId?: string;
			handoffId?: string;
		},
	): {
		readonly ok: boolean;
		readonly messages: readonly Record<string, unknown>[];
		readonly diagnostics: readonly PiBotsStoreReadDiagnostic[];
	};
	readBotRuntimeLedger(
		agentDir?: string,
		options?: {
			includeRuns?: boolean;
			includeHandoffs?: boolean;
			includeMessages?: boolean;
			includeIsolated?: boolean;
			projectDir?: string;
			parentSessionId?: string;
		},
	): {
		readonly ok: boolean;
		readonly runs: readonly (PiBotsRunRecord & Record<string, unknown>)[];
		readonly handoffs: readonly (PiBotsHandoffRecord & Record<string, unknown>)[];
		readonly messages: readonly Record<string, unknown>[];
		readonly diagnostics: readonly PiBotsStoreReadDiagnostic[];
	};
	hasPlanStoreFiles(agentDir?: string): boolean;
	canonicalizeProjectDirSync(raw: unknown): string | null;
	areSameProjectDirsSync(a: string, b: string): boolean;
}

const storeCache = new Map<string, PiBotsStoreBridge>();
const batchCache = new Map<string, PiBotsBatchProtocolBridge>();

export function defaultExtensionRoots(selfDir = dirname(fileURLToPath(import.meta.url))): string[] {
	const roots: string[] = [];
	const push = (root: string) => {
		const resolved = resolve(root);
		if (!roots.includes(resolved)) roots.push(resolved);
	};
	// Packaged layout: nsh-host.mjs sits beside extension-packages/node_modules and node_modules
	// even after hardening.ts sanitizeEnv() strips DRONE_NSH_HOST_BUNDLE_DIR.
	push(join(selfDir, "extension-packages", "node_modules"));
	push(join(selfDir, "node_modules"));
	const bundleDir = process.env.DRONE_NSH_HOST_BUNDLE_DIR?.trim();
	if (bundleDir) {
		push(join(resolve(bundleDir), "extension-packages", "node_modules"));
		push(join(resolve(bundleDir), "node_modules"));
	}
	const resources = (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath;
	if (resources) {
		push(join(resources, "extension-packages", "node_modules"));
		push(join(resources, "harness-package", "node_modules"));
	}
	push(resolve(selfDir, "../../../../extension-packages/node_modules"));
	push(resolve(selfDir, "../../../../node_modules"));
	return roots;
}

function findPiBotsManifest(extensionRoots?: readonly string[]): string | undefined {
	const roots = extensionRoots ?? defaultExtensionRoots();
	for (const modules of roots) {
		const pkgJson = join(modules, "@gyoungwe", "pi-bots", "package.json");
		if (existsSync(pkgJson)) return pkgJson;
	}
	return undefined;
}

/** Loads `@gyoungwe/pi-bots/store` synchronously from bundled/staged roots; returns undefined in zero-domain mode. */
export function loadPiBotsStoreSync(extensionRoots?: readonly string[]): PiBotsStoreBridge | undefined {
	const pkgJson = findPiBotsManifest(extensionRoots);
	if (!pkgJson) return undefined;
	const cached = storeCache.get(pkgJson);
	if (cached) return cached;
	try {
		const mod = createRequire(pkgJson)("@gyoungwe/pi-bots/store") as PiBotsStoreBridge;
		if (typeof mod?.listPlanBoardProjections !== "function") return undefined;
		storeCache.set(pkgJson, mod);
		return mod;
	} catch {
		return undefined;
	}
}

/** Loads `@gyoungwe/pi-bots` batch protocol helpers synchronously; returns undefined in zero-domain mode. */
export function loadPiBotsBatchProtocolSync(
	extensionRoots?: readonly string[],
): PiBotsBatchProtocolBridge | undefined {
	const pkgJson = findPiBotsManifest(extensionRoots);
	if (!pkgJson) return undefined;
	const cached = batchCache.get(pkgJson);
	if (cached) return cached;
	try {
		const mod = createRequire(pkgJson)("@gyoungwe/pi-bots") as PiBotsBatchProtocolBridge;
		if (!Array.isArray(mod?.BATCH_FLUSH_REASONS) || typeof mod?.formatBatchSummary !== "function") {
			return undefined;
		}
		batchCache.set(pkgJson, mod);
		return mod;
	} catch {
		return undefined;
	}
}
