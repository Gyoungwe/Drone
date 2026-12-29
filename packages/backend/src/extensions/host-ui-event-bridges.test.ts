import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { BotHostRuntime } from "../bots/host-runtime";
import { bridgeBackendEvents } from "../nsh-host/events-bridge";
import type { DroneEvent } from "../nsh-host/types";
import { createChildEventBus, getChildEventCaller } from "./child-event-bus";
import {
	bridgeHostUiEvents,
	LAB_TOOLS_TASK_UPDATED_TOPIC,
	MEMORY_GROOM_SUGGESTED_TOPIC,
} from "./host-ui-event-bridges";
import { PI_BOTS_BATCH_SETTLED_TOPIC } from "./pi-bots-events";
import { attachPiBotsRunLifecycle } from "./pi-bots-wakeup";

describe("host UI event bridges (pi-lab-tools:task.updated/v1 & pi-core:memory.groom.suggested)", () => {
	it("forwards valid task.updated and memory.groom.suggested events to NSH DroneEvent stream and redacts secrets", () => {
		const bus = createEventBus();
		const events: DroneEvent[] = [];
		const stopNsh = bridgeBackendEvents({}, (ev) => events.push(ev));
		const stopBus = bridgeHostUiEvents(bus, { cwd: "/tmp/proj-a", getSessionId: () => "sess-42" });

		try {
			bus.emit(LAB_TOOLS_TASK_UPDATED_TOPIC, {
				v: 1,
				kind: "completed",
				taskId: "task-1234",
				title: "Run Slurm DESeq2",
				host: "dell-gpu",
				executionMode: "direct_ssh",
				status: "completed",
				startedAt: "2026-12-29T01:00:00.000Z",
				finishedAt: "2026-12-29T01:00:12.500Z",
				elapsedMs: 12_500,
				exitCode: 0,
				outputPreview: "Done with token sk-1234567890abcdef1234567890",
			});
			bus.emit(MEMORY_GROOM_SUGGESTED_TOPIC, {
				v: 1,
				projectPath: "/tmp/proj-a",
				applicable: 4,
			});
			// Invalid / zero-count events are ignored.
			bus.emit(LAB_TOOLS_TASK_UPDATED_TOPIC, { v: 2, taskId: "bad", host: "h", status: "running" });
			bus.emit(MEMORY_GROOM_SUGGESTED_TOPIC, { v: 1, projectPath: "/tmp/proj-a", applicable: 0 });

			expect(events).toHaveLength(2);
			expect(events[0]).toMatchObject({
				type: "job_updated",
				job: {
					id: "task-1234",
					hostId: "dell-gpu",
					name: "Run Slurm DESeq2",
					state: "succeeded",
					progress: 1,
					elapsed: "12.5s",
					projectDir: "/tmp/proj-a",
					sessionId: "sess-42",
					exitCode: 0,
				},
			});
			if (events[0]?.type === "job_updated") {
				expect(events[0].job.logSnippet).not.toContain("sk-1234567890abcdef1234567890");
			}
			expect(events[1]).toMatchObject({
				type: "memory_groom_suggested",
				projectCwd: "/tmp/proj-a",
				applicableCount: 4,
			});
		} finally {
			stopBus();
			stopNsh();
		}
	});
});

describe("pi-bots:batch.settled/v1 alignment and child-event-bus origin tagging", () => {
	it("tags child-origin pi-bots:batch.settled/v1 and wakes parent once while rejecting wrong sessions", async () => {
		const parentBus = createEventBus();
		const childBus = createChildEventBus(parentBus, "child-1");
		let observedCaller: string | undefined;
		parentBus.on(PI_BOTS_BATCH_SETTLED_TOPIC, (raw) => {
			observedCaller = getChildEventCaller(raw);
		});
		childBus.emit(PI_BOTS_BATCH_SETTLED_TOPIC, { v: 1, batchId: "b-child" });
		expect(observedCaller).toBe("child-1");

		const wakeParentSession = vi.fn(async () => true);
		const detach = attachPiBotsRunLifecycle(parentBus, {
			bots: {} as BotHostRuntime,
			boundSessionId: () => "parent-1",
			wakeParentSession,
		});
		try {
			// Mismatched parentSessionId is ignored and not claimed.
			let wrongClaimed = false;
			parentBus.emit(PI_BOTS_BATCH_SETTLED_TOPIC, {
				v: 1,
				batchId: "b-wrong",
				parentSessionId: "parent-other",
				key: "batch:b-wrong:1:all_settled",
				summary: "wrong parent",
				claim: () => {
					wrongClaimed = true;
				},
			});
			expect(wrongClaimed).toBe(false);
			expect(wakeParentSession).not.toHaveBeenCalled();

			// Matching parentSessionId is claimed synchronously and wakes parent once (idempotent by key).
			let claimedCount = 0;
			const payload = {
				v: 1,
				batchId: "b-1",
				parentSessionId: "parent-1",
				key: "batch:b-1:1:all_settled",
				summary: "[subagent-batch b-1] all settled",
				claim: () => {
					claimedCount += 1;
				},
			};
			parentBus.emit(PI_BOTS_BATCH_SETTLED_TOPIC, payload);
			await vi.waitFor(() => expect(wakeParentSession).toHaveBeenCalledTimes(1));
			parentBus.emit(PI_BOTS_BATCH_SETTLED_TOPIC, payload);
			expect(claimedCount).toBe(2);
			expect(wakeParentSession).toHaveBeenCalledTimes(1);
			expect(wakeParentSession).toHaveBeenCalledWith(
				"parent-1",
				"batch:b-1:1:all_settled",
				"[subagent-batch b-1] all settled",
			);
		} finally {
			detach();
		}
	});
});
