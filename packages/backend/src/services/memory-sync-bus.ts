import { redactSecrets } from "@gyoungwe/drone-contracts";
import type { DroneEvent, MemoryLedgerChangedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { areSameProjectPathsSync, isAbsoluteProjectPath } from "../project/project-path";
import { appendMemoryActivity } from "./memory-activity-log";
import { addMemoryConflict, readMemoryPolicy } from "./memory-conflicts-store";
import { MemorySyncJournal } from "./memory-sync-journal";

export { upsertCoreProfileFallback } from "./memory-fallback-fs";

export const MEMORY_LEDGER_CHANGED_TOPIC = "drone:memory-ledger-changed/v1";
export const MEMORY_SYNC_MAX_TOKENS = 180;
const MAX_DELTA_HISTORY = 100;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

export type MemorySyncScope = "global" | "project" | "core_profile";
export type MemorySyncDeltaKind = "add" | "update" | "undo" | "tidy" | "lock";

export interface MemorySyncDeltaRecord {
	readonly version: number;
	readonly scope: MemorySyncScope;
	readonly projectCwd?: string;
	readonly kind: MemorySyncDeltaKind;
	readonly summary: string;
	readonly activityId?: string;
	readonly createdAt: string;
}

export interface PublishMemoryChangeInput {
	readonly scope: MemorySyncScope;
	readonly projectCwd?: string;
	readonly deltaSummary: string;
	readonly kind?: MemorySyncDeltaKind;
	readonly activityId?: string;
}

export interface SessionEventEmitterLike {
	emit(topic: string, payload: unknown): void;
}

interface AttachedSession {
	readonly sessionId: string;
	readonly projectCwd?: string;
	readonly bus: SessionEventEmitterLike;
}

export function estimateSyncTokens(text: string): number {
	const cjk = text.match(CJK_RE)?.length ?? 0;
	return cjk + Math.ceil(Math.max(0, text.length - cjk) / 4);
}

function normalizeProjectCwd(raw?: string): string | undefined {
	const trimmed = raw?.trim();
	return trimmed && isAbsoluteProjectPath(trimmed) ? trimmed : undefined;
}

function matchesScope(
	delta: Pick<MemorySyncDeltaRecord, "scope" | "projectCwd">,
	sessionProjectCwd?: string,
): boolean {
	if (!delta.projectCwd) {
		return delta.scope === "global" || delta.scope === "core_profile";
	}
	if (!sessionProjectCwd) return false;
	return areSameProjectPathsSync(delta.projectCwd, sessionProjectCwd);
}

function kindPrefix(kind: MemorySyncDeltaKind): string {
	return kind === "add"
		? "+新增"
		: kind === "undo"
			? "-已撤销"
			: kind === "tidy"
				? "~整理"
				: kind === "lock"
					? "~加锁"
					: "~更新";
}

export function formatMemorySyncDiff(
	deltas: readonly MemorySyncDeltaRecord[],
	sinceVersion: number,
	projectCwd?: string,
	maxTokens = MEMORY_SYNC_MAX_TOKENS,
): { readonly latestVersion: number; readonly text: string | null } {
	const scopedProject = normalizeProjectCwd(projectCwd);
	const relevant = deltas.filter((d) => d.version > sinceVersion && matchesScope(d, scopedProject));
	const last = relevant.at(-1);
	const latestVersion = last ? last.version : sinceVersion;
	if (relevant.length === 0) return { latestVersion, text: null };

	const parts = relevant.map((d) => `${kindPrefix(d.kind)} ${d.summary}`);
	const full = `[记忆同步 v${latestVersion}: ${parts.join(" | ")}]`;
	if (estimateSyncTokens(full) <= maxTokens) {
		return { latestVersion, text: full };
	}

	// Greedily include the newest items that fit within budget, then summarize the rest.
	const kept: string[] = [];
	for (let i = parts.length - 1; i >= 0; i -= 1) {
		const part = parts[i];
		if (!part) continue;
		const candidateParts = [part, ...kept];
		const omitted = parts.length - candidateParts.length;
		const suffix = omitted > 0 ? ` | 另有 ${omitted} 项变更（可调 memory_save list 查看）` : "";
		const candidate = `[记忆同步 v${latestVersion}: ${candidateParts.join(" | ")}${suffix}]`;
		if (estimateSyncTokens(candidate) <= maxTokens) {
			kept.unshift(part);
		} else {
			break;
		}
	}
	if (kept.length > 0) {
		const omitted = parts.length - kept.length;
		const suffix = omitted > 0 ? ` | 另有 ${omitted} 项变更（可调 memory_save list 查看）` : "";
		return { latestVersion, text: `[记忆同步 v${latestVersion}: ${kept.join(" | ")}${suffix}]` };
	}
	return {
		latestVersion,
		text: `[记忆同步 v${latestVersion}: 共 ${relevant.length} 项记忆变更（可调 memory_save list 查看）]`,
	};
}

export interface MemorySyncBusOptions {
	readonly agentDir?: string;
}

export class MemorySyncBus {
	private ledgerVersion = 0;
	private readonly history: MemorySyncDeltaRecord[] = [];
	private readonly sessions = new Map<string, AttachedSession>();
	private readonly journal?: MemorySyncJournal;

	constructor(
		private readonly emitDaemonEvent?: (event: DroneEvent) => void,
		options?: MemorySyncBusOptions,
	) {
		if (options?.agentDir?.trim()) {
			this.journal = new MemorySyncJournal(options.agentDir);
		}
	}

	get version(): number {
		return this.ledgerVersion;
	}

	attachSession(sessionId: string, projectCwd: string | undefined, bus: SessionEventEmitterLike): () => void {
		const normalizedCwd = normalizeProjectCwd(projectCwd);
		this.sessions.set(sessionId, { sessionId, projectCwd: normalizedCwd, bus });
		return () => {
			if (this.sessions.get(sessionId)?.bus === bus) {
				this.sessions.delete(sessionId);
			}
		};
	}

	publishChange(input: PublishMemoryChangeInput): MemoryLedgerChangedEvent {
		const rawCwd = input.projectCwd?.trim();
		const projectCwd = normalizeProjectCwd(rawCwd);
		if (rawCwd && !projectCwd) {
			throw new Error("Invalid projectCwd for memory sync event");
		}
		if (input.scope === "project" && !projectCwd) {
			throw new Error("projectCwd is required for project-scoped memory sync events");
		}
		this.ledgerVersion += 1;
		const summary = redactSecrets(input.deltaSummary.replaceAll(/\s+/g, " ").trim()).slice(0, 120);
		const record: MemorySyncDeltaRecord = {
			version: this.ledgerVersion,
			scope: input.scope,
			...(projectCwd ? { projectCwd } : {}),
			kind: input.kind ?? "update",
			summary: summary || "记忆已更新",
			...(input.activityId ? { activityId: input.activityId } : {}),
			createdAt: new Date().toISOString(),
		};
		this.recordAndBroadcast(record);
		this.journal?.append({
			scope: record.scope,
			...(record.projectCwd ? { projectCwd: record.projectCwd } : {}),
			kind: record.kind,
			summary: record.summary,
			...(record.activityId ? { activityId: record.activityId } : {}),
			createdAt: record.createdAt,
		});
		return this.toEvent(record);
	}

	private toEvent(record: MemorySyncDeltaRecord): MemoryLedgerChangedEvent {
		return {
			type: "memory_ledger_changed",
			version: record.version,
			scope: record.scope,
			...(record.projectCwd ? { projectCwd: record.projectCwd } : {}),
			deltaSummary: record.summary,
			...(record.activityId ? { activityId: record.activityId } : {}),
		};
	}

	private recordAndBroadcast(record: MemorySyncDeltaRecord): void {
		this.history.push(record);
		if (this.history.length > MAX_DELTA_HISTORY) {
			this.history.splice(0, this.history.length - MAX_DELTA_HISTORY);
		}
		const event = this.toEvent(record);
		try {
			this.emitDaemonEvent?.(event);
		} catch {
			// Isolate daemon event emitter errors.
		}
		for (const session of this.sessions.values()) {
			if (!matchesScope(record, session.projectCwd)) continue;
			try {
				session.bus.emit(MEMORY_LEDGER_CHANGED_TOPIC, { v: 1, ...event, kind: record.kind });
			} catch {
				// Isolate per-session event bus errors.
			}
		}
	}

	/** Microsecond statSync check for cross-process writes in the shared sync journal. */
	pollExternalChanges(): number {
		if (!this.journal) return 0;
		const incoming = this.journal.pollExternal();
		for (const entry of incoming) {
			this.ledgerVersion += 1;
			const record: MemorySyncDeltaRecord = {
				version: this.ledgerVersion,
				scope: entry.scope,
				...(entry.projectCwd ? { projectCwd: entry.projectCwd } : {}),
				kind: entry.kind,
				summary: redactSecrets(entry.summary).slice(0, 120) || "记忆已更新",
				...(entry.activityId ? { activityId: entry.activityId } : {}),
				createdAt: entry.createdAt || new Date().toISOString(),
			};
			this.recordAndBroadcast(record);
		}
		return incoming.length;
	}

	formatDiffSince(
		sinceVersion: number,
		projectCwd?: string,
		maxTokens = MEMORY_SYNC_MAX_TOKENS,
	): { readonly latestVersion: number; readonly text: string | null } {
		this.pollExternalChanges();
		return formatMemorySyncDiff(this.history, sinceVersion, projectCwd, maxTokens);
	}
}

export interface AskUserRouteEntryLike {
	readonly traceId: string;
	readonly suggestedTitle: string;
	readonly suggestedContent: string;
	readonly sourceSessionId: string;
	readonly sourceProjectCwd?: string;
	readonly suggestedType: string;
	readonly suggestedLayer: "project" | "global";
}

export interface AskUserAutoApplyDeps<T extends AskUserRouteEntryLike = AskUserRouteEntryLike> {
	readonly agentDir: string;
	readonly findConflictingLocked?: (
		entry: T,
	) =>
		| Promise<{ readonly id?: string; readonly file?: string; readonly text: string } | null>
		| { readonly id?: string; readonly file?: string; readonly text: string }
		| null;
	readonly applyEntry: (entry: T) => Promise<{
		readonly file: string;
		readonly revisionId?: number;
		readonly archiveIds?: readonly string[];
	}>;
	readonly syncBus?: MemorySyncBus;
}

export interface AskUserMemoryRouteResult {
	readonly route: "auto_applied" | "conflict" | "proposal";
	readonly reason: string;
	readonly activityId?: string;
	readonly conflictId?: string;
}

/** Routes a confirmed `ask_user` preference through L1/L2 auto-apply or L3 conflict/proposal. */
export async function routeAskUserMemoryProposal<T extends AskUserRouteEntryLike>(
	entry: T,
	options: {
		readonly autoApply?: AskUserAutoApplyDeps<T>;
		readonly emitProposal: (entry: T) => void;
	},
): Promise<AskUserMemoryRouteResult> {
	const auto = options.autoApply;
	if (!auto) {
		options.emitProposal(entry);
		return { route: "proposal", reason: "no_auto_apply_handler" };
	}
	if (readMemoryPolicy(auto.agentDir).mode === "strict_approval") {
		options.emitProposal(entry);
		return { route: "proposal", reason: "strict_approval_mode_enabled" };
	}
	if (entry.suggestedLayer === "project" && !normalizeProjectCwd(entry.sourceProjectCwd)) {
		options.emitProposal(entry);
		return { route: "proposal", reason: "missing_project_cwd" };
	}
	const locked = await auto.findConflictingLocked?.(entry);
	if (locked) {
		const conflict = await addMemoryConflict(auto.agentDir, {
			layer: entry.suggestedLayer,
			...(entry.sourceProjectCwd ? { projectCwd: entry.sourceProjectCwd } : {}),
			reason: "touches_locked_rule",
			...(locked.id ? { existingId: locked.id } : {}),
			...(locked.file ? { existingFile: locked.file } : {}),
			existingText: locked.text,
			existingLocked: true,
			candidateText: entry.suggestedContent,
			candidateOrigin: "ask_user",
			candidateMeta: {
				title: entry.suggestedTitle,
				type: entry.suggestedType,
				traceId: entry.traceId,
			},
		});
		auto.syncBus?.publishChange({
			scope: entry.suggestedLayer,
			...(entry.sourceProjectCwd ? { projectCwd: entry.sourceProjectCwd } : {}),
			kind: "update",
			deltaSummary: `触碰已加锁铁律：${entry.suggestedTitle}`,
		});
		return { route: "conflict", reason: "touches_locked_rule", conflictId: conflict.conflictId };
	}
	const applied = await auto.applyEntry(entry);
	const archiveIds = applied.archiveIds ?? [];
	const activity = await appendMemoryActivity(auto.agentDir, {
		sessionId: entry.sourceSessionId,
		...(entry.sourceProjectCwd ? { projectCwd: entry.sourceProjectCwd } : {}),
		layer: entry.suggestedLayer,
		riskTier: archiveIds.length > 0 ? "L2_AUTO_ARCHIVE" : "L1_AUTO",
		origin: "ask_user",
		action: archiveIds.length > 0 ? "supersede" : "add",
		summary: entry.suggestedTitle,
		targetId: `file:${entry.suggestedLayer}:${applied.file}`,
		affectedFiles: [applied.file],
		archiveIds,
		revisionIds: typeof applied.revisionId === "number" ? [applied.revisionId] : [],
	});
	auto.syncBus?.publishChange({
		scope: entry.suggestedLayer,
		...(entry.sourceProjectCwd ? { projectCwd: entry.sourceProjectCwd } : {}),
		kind: "add",
		deltaSummary: entry.suggestedTitle,
		activityId: activity.activityId,
	});
	return { route: "auto_applied", reason: "user_ask_confirmed", activityId: activity.activityId };
}
