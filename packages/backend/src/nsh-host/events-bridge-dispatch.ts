import type { DispatchEvent } from "@drone/shared";
import type { BackendServices } from "../create-backend";
import type { DroneEvent, ScheduleRunUpdatedEvent } from "./types";

const SCHEDULE_RUN_KINDS = new Set<DispatchEvent["kind"]>(["started", "completed", "failed", "skipped"]);

interface ExtendedDispatchEvent extends DispatchEvent {
	readonly auditRunId?: string;
	readonly proposalCount?: number;
	readonly tokenUsage?: number;
	readonly durationMs?: number;
}

function extractScheduleId(triggerId: string): string | undefined {
	const atIndex = triggerId.indexOf("@");
	const prefix = atIndex > 0 ? triggerId.slice(0, atIndex).trim() : "";
	return prefix || undefined;
}

function mapDispatchOutcome(ev: DispatchEvent): ScheduleRunUpdatedEvent["outcome"] | null {
	if (!SCHEDULE_RUN_KINDS.has(ev.kind)) return null;
	if (ev.kind === "started") return "running";
	if (ev.kind === "skipped") return "skipped";
	if (ev.kind === "failed") return "failed";
	return ev.verdict === "blocked" ? "failed" : "passed";
}

export function mapDispatchEventToScheduleRunUpdated(
	event: DispatchEvent,
	startedAt?: number,
): ScheduleRunUpdatedEvent | null {
	if (event.source !== "schedule") return null;
	const outcome = mapDispatchOutcome(event);
	if (!outcome) return null;
	const ext = event as ExtendedDispatchEvent;
	const scheduleId = extractScheduleId(event.triggerId);
	const runId = event.taskId?.trim() || event.triggerId;
	const summary = event.summary?.trim() || event.reason?.trim() || undefined;
	const durationMs =
		typeof ext.durationMs === "number" && Number.isFinite(ext.durationMs)
			? Math.max(0, ext.durationMs)
			: outcome !== "running" && startedAt !== undefined
				? Math.max(0, event.at - startedAt)
				: undefined;
	const tokenUsage =
		typeof ext.tokenUsage === "number" && Number.isFinite(ext.tokenUsage) && ext.tokenUsage >= 0
			? Math.trunc(ext.tokenUsage)
			: undefined;
	const proposalCount =
		typeof ext.proposalCount === "number" && Number.isFinite(ext.proposalCount) && ext.proposalCount >= 0
			? Math.trunc(ext.proposalCount)
			: undefined;

	return {
		type: "schedule_run_updated",
		...(scheduleId ? { scheduleId } : {}),
		botId: event.botId,
		runId,
		outcome,
		...(event.handoffId ? { handoffId: event.handoffId } : {}),
		...(typeof ext.auditRunId === "string" && ext.auditRunId.trim()
			? { auditRunId: ext.auditRunId.trim() }
			: {}),
		...(proposalCount !== undefined ? { proposalCount } : {}),
		...(summary ? { summary } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(tokenUsage !== undefined ? { tokenUsage } : {}),
		updatedAt: event.at,
	};
}

/** Subscribes schedule calendar updates and `bots.dispatch.onEvent` into `DroneEvent` stream. */
export function subscribeScheduleBridgeEvents(
	backend: Partial<BackendServices>,
	emit: (event: DroneEvent) => void,
	unsubs: Array<() => void>,
): void {
	if (backend.sessions?.onScheduleUpdated) unsubs.push(backend.sessions.onScheduleUpdated(emit));
	if (!backend.bots?.dispatch?.onEvent) return;
	const startedAtByRun = new Map<string, number>();
	unsubs.push(
		backend.bots.dispatch.onEvent((ev) => {
			if (ev.source !== "schedule") return;
			const runKey = ev.taskId?.trim() || ev.triggerId;
			if (ev.kind === "started") {
				startedAtByRun.set(runKey, ev.at);
				if (startedAtByRun.size > 256) {
					const oldest = startedAtByRun.keys().next().value;
					if (oldest) startedAtByRun.delete(oldest);
				}
			}
			const startedAt = startedAtByRun.get(runKey);
			const mapped = mapDispatchEventToScheduleRunUpdated(ev, startedAt);
			if (ev.kind === "completed" || ev.kind === "failed" || ev.kind === "skipped") {
				startedAtByRun.delete(runKey);
			}
			if (mapped) emit(mapped);
		}),
	);
}
