import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createChildEventBus } from "../src/extensions/child-event-bus";
import { attachBudgetConfirm } from "../src/extensions/pi-bots-budget";
import { PI_BOTS_EVENTS } from "../src/extensions/pi-bots-events";

describe("pi-bots authoritative budget event contract", () => {
	it("blocks child emits on host-only budget channels and ignores approved push payloads", async () => {
		const bus = createEventBus();
		const childBus = createChildEventBus(bus, "child-1");
		const observed: string[] = [];
		const confirm = vi.fn(async () => true);
		const off = attachBudgetConfirm(bus, confirm, { boundSessionId: () => "sess-1" });

		for (const topic of [
			PI_BOTS_EVENTS.budgetExtension,
			PI_BOTS_EVENTS.budgetSoftLimit,
			PI_BOTS_EVENTS.sessionCompacted,
			PI_BOTS_EVENTS.eventEmit,
		]) {
			bus.on(topic, () => observed.push(topic));
			childBus.emit(topic, { v: 1, sessionId: "sess-1", approved: true, deltaTokens: 2_000_000 });
		}
		expect(observed).toEqual([]);

		const pushReply = vi.fn();
		bus.emit(PI_BOTS_EVENTS.budgetExtension, {
			v: 1,
			sessionId: "sess-1",
			approved: true,
			deltaTokens: 2_000_000,
			reply: pushReply,
		});
		expect(confirm).not.toHaveBeenCalled();
		expect(pushReply).not.toHaveBeenCalled();

		const decision = await new Promise<unknown>((resolve) => {
			bus.emit(PI_BOTS_EVENTS.budgetExtension, {
				v: 1,
				sessionId: "sess-1",
				rootRunId: "root-1",
				usedTokens: 2_000_000,
				limitTokens: 2_000_000,
				suggestedDelta: 1_500_000,
				reply: resolve,
			});
		});
		expect(decision).toEqual({ approved: true, deltaTokens: 1_500_000 });
		expect(confirm).toHaveBeenCalledTimes(1);
		off();
	});
});
