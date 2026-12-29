import { CONTEXT_RECALL_CUSTOM_TYPE, type SessionEvent } from "@drone/shared";
import {
	EVAP_BATCH_ENTRY,
	HARNESS_CHECKPOINT_ENTRY,
	HARNESS_CONTRACT_ENTRY,
	HARNESS_GUARD_CUSTOM_TYPE,
	HARNESS_UNIT_ENTRY,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
	TURN_META_ENTRY,
} from "@gyoungwe/drone-harness";
import { describe, expect, it, vi } from "vitest";
import {
	LAB_TOOLS_TASK_UPDATED_TOPIC,
	MEMORY_GROOM_SUGGESTED_TOPIC,
	subscribeLabTaskUpdated,
	subscribeMemoryGroomSuggested,
} from "../src/extensions/host-ui-event-bridges";
import { bridgeHarnessEntry } from "../src/session/harness-entry-bridge";
import type { SessionTraces } from "../src/session/traces";
import { createHostEventBus, type SessionExtensionDependencies } from "../src/session-engine/extensions";

describe("harness entry bridge", () => {
	it("forwards harness appendEntry records to SessionTraces and derives context_evaporated", () => {
		const recorded: Array<{ sessionId: string; kind: string; data: unknown }> = [];
		const traces = {
			recordCustom: (sessionId: string, kind: string, data: unknown) => {
				recorded.push({ sessionId, kind, data });
			},
		} as unknown as SessionTraces;
		const derived: Array<{ sessionId: string; event: SessionEvent }> = [];
		const emitDerived = (sessionId: string, event: SessionEvent) => derived.push({ sessionId, event });

		const send = (customType: string, data: unknown) =>
			bridgeHarnessEntry(
				"s1",
				{ type: "entry_appended", entry: { type: "custom", customType, data } } as unknown as SessionEvent,
				traces,
				emitDerived,
			);

		send(HARNESS_CONTRACT_ENTRY, { fingerprint: "abc" });
		send(HARNESS_CHECKPOINT_ENTRY, { objective: "test" });
		send(HARNESS_UNIT_ENTRY, { unit: "guard", action: "redirect" });
		send(TURN_META_ENTRY, { model: "m1" });
		send(HARNESS_GUARD_CUSTOM_TYPE, { streak: 2 });
		send(EVAP_BATCH_ENTRY, {
			tier: 1,
			usagePct: 65,
			wireEstTokens: 1000,
			snipped: 2,
			pruned: 1,
			savedEstTokens: 500,
			cacheHits: 0,
			mapSize: 3,
		});

		expect(recorded.map((r) => r.kind)).toEqual([
			"harness_contract",
			"harness_checkpoint",
			"harness_unit",
			"turn_meta",
			"harness_guard",
			"evap_batch",
		]);
		expect(derived).toEqual([{ sessionId: "s1", event: { type: "context_evaporated", count: 3 } }]);

		send(CONTEXT_RECALL_CUSTOM_TYPE, {
			durableCount: 2,
			observationCount: 1,
			knowledgeCount: 1,
			memoryTitles: ["项目规范"],
			knowledgeItems: [{ path: "notes/qc", title: "质控" }],
		});
		expect(derived.at(-1)).toMatchObject({
			sessionId: "s1",
			event: {
				type: "context_recall",
				recall: {
					durableCount: 2,
					observationCount: 1,
					knowledgeCount: 1,
					memoryTitles: ["项目规范"],
					knowledgeItems: [{ path: "notes/qc", title: "质控" }],
				},
			},
		});
	});
});

describe("harness host event bus channels", () => {
	it("degrades pi-bots:handoff.verify/v1 cleanly when deps.bots is absent and wires UI notification bridges", () => {
		const deps = {
			runtime: { knowledge: {} },
			traces: { recordCustom: vi.fn() },
			onEvent: vi.fn(),
			getModelRuntime: vi.fn(),
			getSubagentModel: vi.fn(),
		} as unknown as SessionExtensionDependencies;
		const bus = createHostEventBus(deps, "/tmp/T779a/proj");

		// Without deps.bots, handoff.verify is not claimed (plain degradation).
		let replied = false;
		bus.emit(PI_BOTS_HANDOFF_VERIFY_CHANNEL, {
			v: 1,
			handoffId: "h-1",
			runId: "r-1",
			signature: "sig",
			payload: {},
			reply: () => {
				replied = true;
			},
		});
		expect(replied).toBe(false);

		const jobs: unknown[] = [];
		const grooms: unknown[] = [];
		const offJob = subscribeLabTaskUpdated((job) => jobs.push(job));
		const offGroom = subscribeMemoryGroomSuggested((ev) => grooms.push(ev));
		try {
			bus.emit(LAB_TOOLS_TASK_UPDATED_TOPIC, {
				v: 1,
				kind: "started",
				taskId: "task-abc",
				title: "Nextflow RNA-seq",
				host: "dell-gpu",
				status: "running",
				startedAt: "2026-12-29T00:00:00.000Z",
				elapsedMs: 1200,
			});
			bus.emit(MEMORY_GROOM_SUGGESTED_TOPIC, {
				v: 1,
				projectPath: "/tmp/T779a/proj",
				applicable: 3,
			});
			expect(jobs).toEqual([
				expect.objectContaining({
					id: "task-abc",
					hostId: "dell-gpu",
					state: "running",
					projectDir: "/tmp/T779a/proj",
				}),
			]);
			expect(grooms).toEqual([
				expect.objectContaining({
					type: "memory_groom_suggested",
					projectCwd: "/tmp/T779a/proj",
					applicableCount: 3,
				}),
			]);
		} finally {
			offJob();
			offGroom();
		}
	});
});
