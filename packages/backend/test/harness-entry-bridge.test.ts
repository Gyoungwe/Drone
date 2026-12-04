import type { SessionEvent } from "@drone/shared";
import {
	DELIVERY_CHECK_CHANNEL,
	DELIVERY_CUSTOM_TYPE,
	type DeliveryCheckRequest,
	EVAP_BATCH_ENTRY,
	HARNESS_CHECKPOINT_ENTRY,
	HARNESS_CONTRACT_ENTRY,
	HARNESS_GUARD_CUSTOM_TYPE,
	HARNESS_UNIT_ENTRY,
	KNOWLEDGE_REVIEW_CHANNEL,
	TURN_META_ENTRY,
} from "@gyoungwe/drone-harness";
import { describe, expect, it, vi } from "vitest";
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
		send(DELIVERY_CUSTOM_TYPE, { status: { complete: false }, message: "incomplete" });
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
			"harness_delivery",
			"evap_batch",
		]);
		expect(derived).toEqual([{ sessionId: "s1", event: { type: "context_evaporated", count: 3 } }]);
	});
});

describe("harness host event bus channels", () => {
	it("wires drone:knowledge-review/v1 and drone:delivery-check/v1 on createHostEventBus", () => {
		const schedule = vi.fn();
		const deps = {
			runtime: { knowledge: { reviewer: { schedule } } },
			setMcpStatus: vi.fn(),
			traces: { recordCustom: vi.fn() },
			onEvent: vi.fn(),
			getModelRuntime: vi.fn(),
			getSubagentModel: vi.fn(),
		} as unknown as SessionExtensionDependencies;
		const bus = createHostEventBus(deps, "/tmp/T779a/proj");

		bus.emit(KNOWLEDGE_REVIEW_CHANNEL, {
			v: 1,
			sessionId: "s-review",
			snapshot: { enabled: true, body: "", milestoneId: "m1", deliverables: [] },
		});
		expect(schedule).toHaveBeenCalledWith({
			sessionId: "s-review",
			snapshot: { enabled: true, body: "", milestoneId: "m1", deliverables: [] },
			trigger: "milestone-complete",
		});

		// Without deps.bots, delivery-check is not claimed (plain degradation).
		let claimed = false;
		const req: DeliveryCheckRequest = {
			v: 1,
			paths: ["/tmp/T779a/a.txt"],
			ref: "deliver:1",
			cwd: "/tmp/T779a",
			claim: () => {
				claimed = true;
				return vi.fn();
			},
		};
		bus.emit(DELIVERY_CHECK_CHANNEL, req);
		expect(claimed).toBe(false);
	});
});
