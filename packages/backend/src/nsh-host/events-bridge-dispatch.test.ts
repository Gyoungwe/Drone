import type { DispatchEvent } from "@drone/shared";
import { expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { bridgeBackendEvents } from "./events-bridge";
import type { DroneEvent, ScheduleRunUpdatedEvent } from "./types";

const DECISION_NONE = { score: null, threshold: null };

function makeEvent(
	overrides: Partial<DispatchEvent> & Pick<DispatchEvent, "seq" | "at" | "kind">,
): DispatchEvent {
	return {
		taskId: "task-1",
		botId: "review",
		botName: "审核助手",
		source: "schedule",
		triggerId: "review.abc1234567@2026-12-27T13:00:00.000Z",
		goal: "每周巡检",
		routineName: "每周科研工作台进化巡检",
		project: null,
		decision: DECISION_NONE,
		...overrides,
	};
}

function createDispatchBridgeFixture() {
	let listener: ((event: DispatchEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const backend = {
		bots: {
			dispatch: {
				onEvent: (fn: (event: DispatchEvent) => void) => {
					listener = fn;
					return () => {
						listener = undefined;
					};
				},
			},
		},
	} as unknown as Partial<BackendServices>;
	const detach = bridgeBackendEvents(backend, (ev) => emitted.push(ev));
	return {
		push: (ev: DispatchEvent) => listener?.(ev),
		emitted,
		detach,
	};
}

it("broadcasts schedule_run_updated for started and completed schedule runs with duration and metadata (G3)", () => {
	const { push, emitted, detach } = createDispatchBridgeFixture();
	push(makeEvent({ seq: 1, at: 10_000, kind: "started" }));
	push(
		makeEvent({
			seq: 2,
			at: 28_500,
			kind: "completed",
			verdict: "pass",
			handoffId: "ho-rsi-1",
			summary: "本周巡检完成，发现 2 条改进建议",
			...({ auditRunId: "audit-2026w52", proposalCount: 2, tokenUsage: 14_200 } as Record<string, unknown>),
		}),
	);

	const runEvents = emitted.filter((e): e is ScheduleRunUpdatedEvent => e.type === "schedule_run_updated");
	expect(runEvents).toEqual([
		{
			type: "schedule_run_updated",
			scheduleId: "review.abc1234567",
			botId: "review",
			runId: "task-1",
			outcome: "running",
			updatedAt: 10_000,
		},
		{
			type: "schedule_run_updated",
			scheduleId: "review.abc1234567",
			botId: "review",
			runId: "task-1",
			outcome: "passed",
			handoffId: "ho-rsi-1",
			auditRunId: "audit-2026w52",
			proposalCount: 2,
			summary: "本周巡检完成，发现 2 条改进建议",
			durationMs: 18_500,
			tokenUsage: 14_200,
			updatedAt: 28_500,
		},
	]);
	detach();
	push(makeEvent({ seq: 5, at: 50_000, kind: "started", taskId: "task-after-detach" }));
	expect(emitted).toHaveLength(2);
});

it("broadcasts schedule_run_updated for skipped and failed schedule runs (G3)", () => {
	const { push, emitted, detach } = createDispatchBridgeFixture();
	push(
		makeEvent({
			seq: 3,
			at: 30_000,
			kind: "skipped",
			taskId: "task-2",
			reason: "background-off: background jobs are switched off",
		}),
	);
	push(makeEvent({ seq: 4, at: 40_000, kind: "failed", taskId: "task-3", reason: "run-timeout" }));

	expect(emitted).toEqual([
		{
			type: "schedule_run_updated",
			scheduleId: "review.abc1234567",
			botId: "review",
			runId: "task-2",
			outcome: "skipped",
			summary: "background-off: background jobs are switched off",
			updatedAt: 30_000,
		},
		{
			type: "schedule_run_updated",
			scheduleId: "review.abc1234567",
			botId: "review",
			runId: "task-3",
			outcome: "failed",
			summary: "run-timeout",
			updatedAt: 40_000,
		},
	]);
	detach();
});

it("ignores channel events and non-lifecycle dispatch states, and maps blocked verdict to failed", () => {
	const { push, emitted, detach } = createDispatchBridgeFixture();

	push(makeEvent({ seq: 1, at: 1000, kind: "received" }));
	push(makeEvent({ seq: 2, at: 2000, kind: "queued" }));
	push(makeEvent({ seq: 3, at: 3000, kind: "started", source: "channel" }));
	push(
		makeEvent({
			seq: 4,
			at: 4000,
			kind: "completed",
			verdict: "blocked",
			summary: "需要用户授权",
		}),
	);

	expect(emitted).toEqual([
		{
			type: "schedule_run_updated",
			scheduleId: "review.abc1234567",
			botId: "review",
			runId: "task-1",
			outcome: "failed",
			summary: "需要用户授权",
			updatedAt: 4000,
		},
	]);
	detach();
});
