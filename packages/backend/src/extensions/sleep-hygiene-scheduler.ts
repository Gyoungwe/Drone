import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DroneEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { appendMemoryActivity } from "../services/memory-activity-log";
import { addMemoryConflict, readMemoryPolicy } from "../services/memory-conflicts-store";
import { resolveGlobalMemoryDir } from "../services/memory-global-dir";
import type { MemorySyncBus } from "../services/memory-sync-bus";
import type { HostLocalEmbedBridge } from "./local-embed-host";

const DEFAULT_STATE_FILE = ".sleep-hygiene-state.json";
export const MAX_SLEEP_HYGIENE_PROJECTS = 5;
export const SLEEP_HYGIENE_ACTIVE_WINDOW_MS = 7 * 86_400_000;

export function selectRecentTrustedProjects(
	sessions: readonly { readonly cwd?: string; readonly modifiedAt?: number; readonly createdAt?: number }[],
	opts: {
		readonly nowMs?: number;
		readonly maxProjects?: number;
		readonly isProtected?: (dir: string) => boolean;
		readonly isTrusted?: (dir: string) => boolean;
	} = {},
): string[] {
	const nowMs = opts.nowMs ?? Date.now();
	const cutoff = nowMs - SLEEP_HYGIENE_ACTIVE_WINDOW_MS;
	const max = opts.maxProjects ?? MAX_SLEEP_HYGIENE_PROJECTS;
	const latestByReal = new Map<string, number>();
	for (const s of sessions) {
		const raw = typeof s.cwd === "string" ? s.cwd.trim() : "";
		const ts = Number(s.modifiedAt ?? s.createdAt ?? 0);
		if (!raw || raw.includes("\0") || !isAbsolute(raw) || !Number.isFinite(ts) || ts < cutoff) continue;
		const st = lstatSync(raw, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
		let real: string;
		try {
			real = realpathSync(raw);
		} catch {
			continue;
		}
		if (opts.isProtected?.(real)) continue;
		if (opts.isTrusted && !opts.isTrusted(real)) continue;
		const prev = latestByReal.get(real) ?? -1;
		if (ts > prev) latestByReal.set(real, ts);
	}
	return [...latestByReal.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, max)
		.map(([dir]) => dir);
}

export interface SleepHygieneReportContext {
	readonly layer: "global" | "project";
	readonly projectCwd?: string;
	readonly memoryDir: string;
}

export interface HostSleepHygieneLike {
	readonly SLEEP_HYGIENE_STATE_FILE?: string;
	shouldRunSleepHygiene?(
		state: unknown,
		now?: Date,
		opts?: { readonly catchUpAfterMs?: number; readonly force?: boolean },
	): { readonly due?: boolean; readonly shouldRun?: boolean };
	readSleepHygieneState?(statePath: string): unknown;
	runSleepHygiene?(options: {
		readonly location: {
			readonly layer: "project" | "global";
			readonly projectPath?: string;
			readonly globalDir?: string | null;
		};
		readonly embedTexts?: ReturnType<HostLocalEmbedBridge["createSleepEmbedder"]>;
		readonly enableL3GrayZone?: boolean;
		readonly policyMode?: "auto_reversible" | "strict_approval";
		readonly autoApply?: boolean;
		readonly now?: Date;
	}): Promise<unknown>;
}

export interface SleepHygieneIdleSchedulerOptions {
	readonly agentDir: string;
	readonly isIdle: () => boolean;
	readonly loadSleepHygiene: () => Promise<HostSleepHygieneLike | undefined>;
	readonly listProjectCwds?: () => Promise<readonly string[]> | readonly string[];
	readonly embedBridge?: HostLocalEmbedBridge;
	readonly initialDelayMs?: number;
	readonly intervalMs?: number;
	readonly now?: () => Date;
	readonly onReport?: (report: unknown, context: SleepHygieneReportContext) => unknown;
	readonly onError?: (error: unknown) => void;
}

type SleepReportLike = {
	undoGroupId?: string;
	activitySummary?: string;
	layer1?: {
		exactDuplicatesFolded?: number;
		expiredArchived?: readonly string[];
		foldedGroups?: readonly { primaryFile: string; removedFiles: readonly string[] }[];
	};
	autoApplied?: readonly {
		file?: string;
		mergedFile?: string;
		archiveIds?: readonly string[];
		revisionIds?: readonly number[];
	}[];
	conflicts?: readonly Record<string, unknown>[];
};

export async function persistSleepHygieneReport(
	deps: {
		readonly agentDir: string;
		readonly syncBus?: MemorySyncBus;
		readonly emitEvent?: (event: DroneEvent) => void;
	},
	rawReport: unknown,
	ctx: SleepHygieneReportContext,
): Promise<{ readonly activityId?: string; readonly conflictsAdded: number }> {
	const report = (rawReport && typeof rawReport === "object" ? rawReport : null) as SleepReportLike | null;
	if (!report) return { conflictsAdded: 0 };
	const folded = report.layer1?.exactDuplicatesFolded ?? 0;
	const expired = report.layer1?.expiredArchived ?? [];
	const autoApplied = report.autoApplied ?? [];
	const scopeCwd = ctx.projectCwd ? { projectCwd: ctx.projectCwd } : {};
	let activityId: string | undefined;
	if (folded > 0 || expired.length > 0 || autoApplied.length > 0) {
		const files = new Set<string>(expired);
		const archiveIds = new Set<string>();
		const revisionIds: number[] = [];
		for (const g of report.layer1?.foldedGroups ?? []) {
			files.add(g.primaryFile);
			for (const f of g.removedFiles) files.add(f);
		}
		for (const item of autoApplied) {
			if (item.file) files.add(item.file);
			if (item.mergedFile) files.add(item.mergedFile);
			for (const aid of item.archiveIds ?? []) archiveIds.add(aid);
			for (const rid of item.revisionIds ?? []) revisionIds.push(rid);
		}
		const summary =
			report.activitySummary?.trim() ||
			`睡眠保洁：折叠 ${folded} 条重复、归档 ${expired.length} 条过期、合并 ${autoApplied.length} 项`;
		activityId = (
			await appendMemoryActivity(deps.agentDir, {
				...(report.undoGroupId ? { undoGroupId: report.undoGroupId } : {}),
				layer: ctx.layer,
				...scopeCwd,
				riskTier: expired.length > 0 || archiveIds.size > 0 ? "L2_AUTO_ARCHIVE" : "L1_AUTO",
				origin: "sleep_tidy",
				action: autoApplied.length > 0 || folded > 0 ? "consolidate" : "archive",
				summary,
				affectedFiles: [...files],
				archiveIds: [...archiveIds],
				revisionIds,
				memoryDir: ctx.memoryDir,
			})
		).activityId;
	}
	let conflictsAdded = 0;
	for (const c of report.conflicts ?? []) {
		const cand = typeof c.candidateText === "string" ? c.candidateText : "";
		if (!cand.trim()) continue;
		await addMemoryConflict(deps.agentDir, {
			layer: ctx.layer,
			...scopeCwd,
			reason: typeof c.reason === "string" ? c.reason : "contradicts_high_confidence_rule",
			...(typeof c.existingId === "string" ? { existingId: c.existingId } : {}),
			...(typeof c.existingFile === "string" ? { existingFile: c.existingFile } : {}),
			existingText: typeof c.existingText === "string" ? c.existingText : "",
			existingLocked: c.existingLocked === true,
			candidateText: cand,
			candidateOrigin: typeof c.candidateOrigin === "string" ? c.candidateOrigin : "sleep_tidy",
		});
		conflictsAdded += 1;
	}
	if (activityId || conflictsAdded > 0) {
		const deltaSummary =
			report.activitySummary?.trim() ||
			(conflictsAdded > 0 ? `睡眠保洁发现 ${conflictsAdded} 项记忆冲突` : "睡眠保洁已完成整理");
		const base = { scope: ctx.layer, ...scopeCwd, deltaSummary, ...(activityId ? { activityId } : {}) };
		if (deps.syncBus) deps.syncBus.publishChange({ ...base, kind: "tidy" });
		else deps.emitEvent?.({ type: "memory_ledger_changed", version: Date.now(), ...base });
	}
	return { ...(activityId ? { activityId } : {}), conflictsAdded };
}

/** Daily idle-window bridge that triggers `pi-core` sleep hygiene across global + recent trusted projects. */
export class SleepHygieneIdleScheduler {
	private initialTimer: ReturnType<typeof setTimeout> | undefined;
	private intervalTimer: ReturnType<typeof setInterval> | undefined;
	private running = false;
	private stopped = false;

	constructor(private readonly options: SleepHygieneIdleSchedulerOptions) {}

	start(): void {
		if (this.stopped || this.initialTimer || this.intervalTimer) return;
		this.initialTimer = setTimeout(
			() => void this.runIfDue(),
			Math.max(0, this.options.initialDelayMs ?? 30_000),
		);
		this.initialTimer.unref?.();
		this.intervalTimer = setInterval(
			() => void this.runIfDue(),
			Math.max(1_000, this.options.intervalMs ?? 30 * 60_000),
		);
		this.intervalTimer.unref?.();
	}

	async runIfDue(): Promise<boolean> {
		if (this.stopped || this.running || !this.options.isIdle()) return false;
		this.running = true;
		try {
			const lib = await this.options.loadSleepHygiene();
			if (this.stopped || !lib?.runSleepHygiene) return false;
			const now = this.options.now?.() ?? new Date();
			const policy = readMemoryPolicy(this.options.agentDir);
			const globalDir = resolveGlobalMemoryDir({ agentDir: this.options.agentDir });
			const embedTexts = this.options.embedBridge?.createSleepEmbedder();
			const targets = [
				{
					loc: { layer: "global" as const, globalDir },
					ctx: { layer: "global" as const, memoryDir: globalDir },
				},
				...(await this.collectRecentProjects()).map((cwd) => ({
					loc: { layer: "project" as const, projectPath: cwd },
					ctx: {
						layer: "project" as const,
						projectCwd: cwd,
						memoryDir: join(cwd, ".pi", "pi-core", "memory"),
					},
				})),
			];
			let ranAny = false;
			for (const t of targets) {
				if (this.stopped || !this.options.isIdle()) break;
				try {
					if (lib.shouldRunSleepHygiene && lib.readSleepHygieneState) {
						const st = lib.readSleepHygieneState(
							join(t.ctx.memoryDir, lib.SLEEP_HYGIENE_STATE_FILE ?? DEFAULT_STATE_FILE),
						);
						const chk = lib.shouldRunSleepHygiene(st, now);
						if (!(typeof chk?.due === "boolean" ? chk.due : Boolean(chk?.shouldRun))) continue;
					}
					const report = await lib.runSleepHygiene({
						location: t.loc,
						...(embedTexts ? { embedTexts } : {}),
						enableL3GrayZone: false,
						policyMode: policy.mode,
						autoApply: policy.mode !== "strict_approval",
						now,
					});
					ranAny = true;
					await this.options.onReport?.(report, t.ctx);
				} catch (error) {
					try {
						this.options.onError?.(error);
					} catch {
						// Isolate error handler failures so remaining projects still run.
					}
				}
			}
			return ranAny;
		} catch (error) {
			try {
				this.options.onError?.(error);
			} catch {
				return false;
			}
			return false;
		} finally {
			this.running = false;
		}
	}

	private async collectRecentProjects(): Promise<string[]> {
		const out: string[] = [];
		const seen = new Set<string>();
		for (const item of (await this.options.listProjectCwds?.()) ?? []) {
			const trimmed = typeof item === "string" ? item.trim() : "";
			if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed) || seen.has(trimmed)) continue;
			seen.add(trimmed);
			out.push(trimmed);
			if (out.length >= MAX_SLEEP_HYGIENE_PROJECTS) break;
		}
		return out;
	}

	stop(): void {
		this.stopped = true;
		if (this.initialTimer) clearTimeout(this.initialTimer);
		if (this.intervalTimer) clearInterval(this.intervalTimer);
		this.initialTimer = this.intervalTimer = undefined;
	}
}
