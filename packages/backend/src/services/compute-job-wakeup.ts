import type { JobRecord, JobState } from "@drone/compute";
import type { ComputeEvent, ComputeServicePort } from "./compute";

export type TerminalJobStatus = "succeeded" | "failed" | "cancelled";

export interface ComputeJobFinishedPayload extends Record<string, unknown> {
	readonly jobId: string;
	readonly status: TerminalJobStatus;
	readonly exitCode?: number;
	readonly outputDir?: string;
	readonly elapsedMs?: number;
	readonly hostId?: string;
	readonly scheduler?: string;
	readonly schedulerJobId?: string;
	readonly maxRss?: string;
	readonly finishedAt: number;
}

export interface ComputeWakeupRelay {
	emitInternalEvent(topic: "compute.job_finished", payload: ComputeJobFinishedPayload): Promise<void> | void;
}

export interface ComputeJobWakeupDeps {
	readonly compute: Pick<ComputeServicePort, "onEvent" | "getJob">;
	readonly waitRelay: ComputeWakeupRelay;
	readonly now?: () => number;
}

const TERMINAL_STATUSES: ReadonlySet<JobState> = new Set(["succeeded", "failed", "cancelled"]);

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function parseTimestampMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function readNumber(record: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
}

export function resolveTerminalStatus(event: ComputeEvent): TerminalJobStatus | null {
	if (event.status && TERMINAL_STATUSES.has(event.status)) {
		return event.status as TerminalJobStatus;
	}
	if (event.type === "cancelled") return "cancelled";
	return null;
}

export function buildJobFinishedPayload(
	event: ComputeEvent,
	status: TerminalJobStatus,
	job: JobRecord | null,
	nowMs: number,
): ComputeJobFinishedPayload {
	const raw = asRecord(job);
	const spec = asRecord(raw.spec);
	const statusObj = asRecord(raw.status);
	const startedAt =
		parseTimestampMs(raw.startedAt) ??
		parseTimestampMs(statusObj.startedAt) ??
		parseTimestampMs(raw.createdAt);
	const finishedAt =
		parseTimestampMs(raw.finishedAt) ?? parseTimestampMs(statusObj.finishedAt) ?? event.at ?? nowMs;
	const elapsedMs = startedAt !== undefined ? Math.max(0, finishedAt - startedAt) : undefined;
	const exitCode = readNumber(raw, "exitCode") ?? readNumber(statusObj, "exitCode");
	const outputDir =
		readString(raw, "outputDir", "collectedDir") ??
		readString(spec, "outputDir", "workDir") ??
		readString(statusObj, "outputDir");
	const hostId = readString(raw, "hostAlias", "hostId") ?? readString(spec, "hostAlias", "host");
	const scheduler = readString(raw, "scheduler") ?? readString(statusObj, "scheduler");
	const schedulerJobId =
		readString(raw, "schedulerJobId", "remoteId") ?? readString(statusObj, "schedulerJobId", "remoteId");
	const maxRss = readString(raw, "maxRss") ?? readString(statusObj, "maxRss");
	return {
		jobId: event.jobId,
		status,
		...(exitCode !== undefined ? { exitCode } : {}),
		...(outputDir ? { outputDir } : {}),
		...(elapsedMs !== undefined ? { elapsedMs } : {}),
		...(hostId ? { hostId } : {}),
		...(scheduler ? { scheduler } : {}),
		...(schedulerJobId ? { schedulerJobId } : {}),
		...(maxRss ? { maxRss } : {}),
		finishedAt,
	};
}

const MAX_NOTIFIED_JOBS = 2048;

/**
 * Bridges terminal compute job transitions (local, SSH, Slurm, PBS) onto
 * `WaitRelayService` so armed `bot_wait` watchers wake automatically once per job.
 */
export function attachComputeJobWakeup(deps: ComputeJobWakeupDeps): () => void {
	const notified = new Set<string>();
	const now = deps.now ?? (() => Date.now());
	const unsubscribe = deps.compute.onEvent((event) => {
		const status = resolveTerminalStatus(event);
		if (!status || notified.has(event.jobId)) return;
		if (notified.size >= MAX_NOTIFIED_JOBS) {
			const oldest = notified.values().next().value;
			if (oldest !== undefined) notified.delete(oldest);
		}
		notified.add(event.jobId);
		void Promise.resolve(deps.compute.getJob(event.jobId))
			.catch(() => null)
			.then((job) => {
				const payload = buildJobFinishedPayload(event, status, job, now());
				return deps.waitRelay.emitInternalEvent("compute.job_finished", payload);
			})
			.catch(() => undefined);
	});
	return () => {
		unsubscribe();
		notified.clear();
	};
}
