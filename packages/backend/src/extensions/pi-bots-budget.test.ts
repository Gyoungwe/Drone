import {
	createEventBus,
	type EventBus,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createChildEventBus } from "./child-event-bus";
import { makeHarnessExtension } from "./harness";
import type { HostEventHub } from "./host-events";
import {
	attachBudgetConfirm,
	DEFAULT_BUDGET_EXTEND_TOKENS,
	emitSessionCompacted,
	MAX_BUDGET_EXTEND_TOKENS,
	parseSwarmBudgetDelta,
} from "./pi-bots-budget";
import { PI_BOTS_EVENTS } from "./pi-bots-events";

function request(bus: Pick<EventBus, "emit">, channel: string, payload: Record<string, unknown>) {
	return new Promise<Record<string, unknown>>((resolve) => {
		bus.emit(channel, {
			v: 1,
			...payload,
			reply: (value: unknown) => resolve(value as Record<string, unknown>),
		});
	});
}

describe("parseSwarmBudgetDelta", () => {
	it("parses valid positive +<N>m and +<N>k deltas within cap", () => {
		expect(parseSwarmBudgetDelta("+2m")).toEqual({ ok: true, tokens: 2_000_000, label: "+2m" });
		expect(parseSwarmBudgetDelta(" +1M ")).toEqual({ ok: true, tokens: 1_000_000, label: "+1m" });
		expect(parseSwarmBudgetDelta("+500k")).toEqual({ ok: true, tokens: 500_000, label: "+500k" });
		expect(parseSwarmBudgetDelta("+20m")).toEqual({
			ok: true,
			tokens: MAX_BUDGET_EXTEND_TOKENS,
			label: "+20m",
		});
	});

	it("rejects zero, negative, decimals, missing plus, invalid units, and overflow values", () => {
		for (const bad of ["", "2m", "+0m", "-2m", "+1.5m", "+2g", "+21m", "+20001k", "+999999999999m", "abc"]) {
			expect(parseSwarmBudgetDelta(bad).ok, bad).toBe(false);
		}
	});
});

describe("pi-bots session_compact broadcast", () => {
	it("broadcasts pi-bots:session.compacted/v1 from drone-host main session_compact hook", () => {
		const bus = createEventBus();
		const received: unknown[] = [];
		bus.on(PI_BOTS_EVENTS.sessionCompacted, (payload) => received.push(payload));

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
		const pi = {
			events: bus,
			on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => void) => {
				handlers.set(event, fn);
			},
			registerTool: vi.fn(),
		} as unknown as ExtensionAPI;

		const hostEvents = {
			attach: () => () => undefined,
			forgedIds: () => [],
		} as unknown as HostEventHub;

		const ext = makeHarnessExtension({ credentials: {} as never, hostEvents }, "main");
		(typeof ext === "function" ? ext : ext.factory)(pi);

		const ctx = {
			sessionManager: { getSessionId: () => "sess-compact-1" },
			getContextUsage: () => ({ tokens: 18_500, contextWindow: 1_000_000 }),
		} as unknown as ExtensionContext;

		handlers.get("session_compact")?.({ compactionEntry: { tokensBefore: 245_000 } }, ctx);

		expect(received).toHaveLength(1);
		expect(received[0]).toMatchObject({
			v: 1,
			sessionId: "sess-compact-1",
			tokensBefore: 245_000,
			tokensAfter: 18_500,
		});
		expect(typeof (received[0] as { compactedAt?: unknown }).compactedAt).toBe("number");
	});

	it("does not broadcast session.compacted from child bot sessions and omits unavailable token fields", () => {
		const bus = createEventBus();
		const received: unknown[] = [];
		bus.on(PI_BOTS_EVENTS.sessionCompacted, (payload) => received.push(payload));

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
		const pi = {
			events: bus,
			on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => void) => {
				handlers.set(event, fn);
			},
			registerTool: vi.fn(),
		} as unknown as ExtensionAPI;
		const hostEvents = { attach: () => () => undefined, forgedIds: () => [] } as unknown as HostEventHub;
		const ext = makeHarnessExtension({ credentials: {} as never, hostEvents }, "bot");
		(typeof ext === "function" ? ext : ext.factory)(pi);

		const ctx = {
			sessionManager: { getSessionId: () => "sess-child-1" },
			getContextUsage: () => ({ tokens: null, contextWindow: 200_000 }),
		} as unknown as ExtensionContext;
		handlers.get("session_compact")?.({}, ctx);
		expect(received).toHaveLength(0);

		const direct = emitSessionCompacted(bus, {}, ctx, () => 1700000000000);
		expect(direct).toEqual({ v: 1, sessionId: "sess-child-1", compactedAt: 1700000000000 });
	});
});

describe("attachBudgetConfirm soft-limit confirmation bridge", () => {
	it("approves, declines, clamps suggested delta, deduplicates in-flight, and fails closed without confirm", async () => {
		const bus = createEventBus();
		const confirm = vi.fn(async () => true);
		const off = attachBudgetConfirm(bus, confirm);

		const approved = await request(bus, PI_BOTS_EVENTS.budgetExtension, {
			sessionId: "sess-1",
			rootRunId: "root-1",
			usedTokens: 2_050_000,
			limitTokens: 2_000_000,
			planId: "plan-alpha",
		});
		expect(approved).toEqual({ approved: true, deltaTokens: DEFAULT_BUDGET_EXTEND_TOKENS });
		expect(confirm).toHaveBeenCalledTimes(1);

		const clamped = await request(bus, PI_BOTS_EVENTS.budgetExtension, {
			sessionId: "sess-1",
			rootRunId: "root-1",
			usedTokens: 2_050_000,
			limitTokens: 4_000_000,
			suggestedDelta: 99_000_000,
		});
		expect(clamped).toEqual({ approved: true, deltaTokens: MAX_BUDGET_EXTEND_TOKENS });

		let release!: (answer: boolean) => void;
		confirm.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)));
		const p1 = request(bus, PI_BOTS_EVENTS.budgetExtension, {
			sessionId: "sess-dup",
			rootRunId: "root-dup",
			usedTokens: 2_000_000,
			limitTokens: 2_000_000,
		});
		const p2 = request(bus, PI_BOTS_EVENTS.budgetExtension, {
			sessionId: "sess-dup",
			rootRunId: "root-dup",
			usedTokens: 2_000_000,
			limitTokens: 2_000_000,
		});
		release(false);
		expect(await Promise.all([p1, p2])).toEqual([
			{ approved: false, deltaTokens: 0, reason: "User declined subagent budget extension." },
			{ approved: false, deltaTokens: 0, reason: "User declined subagent budget extension." },
		]);
		expect(confirm).toHaveBeenCalledTimes(3);

		// Host->pi-bots approved push on the same topic must be ignored (never re-enters confirm or calls reply).
		const pushReply = vi.fn();
		bus.emit(PI_BOTS_EVENTS.budgetExtension, {
			v: 1,
			sessionId: "sess-1",
			approved: true,
			deltaTokens: 2_000_000,
			reply: pushReply,
		});
		bus.emit(PI_BOTS_EVENTS.budgetExtension, {
			v: 1,
			sessionId: "sess-1",
			approved: true,
			deltaTokens: 2_000_000,
		});
		expect(confirm).toHaveBeenCalledTimes(3);
		expect(pushReply).not.toHaveBeenCalled();
		off();

		const unattendedBus = createEventBus();
		const offUnattended = attachBudgetConfirm(unattendedBus, undefined);
		const denied = await request(unattendedBus, PI_BOTS_EVENTS.budgetExtension, {
			sessionId: "sess-unattended",
			rootRunId: "root-unattended",
			usedTokens: 2_000_000,
			limitTokens: 2_000_000,
		});
		expect(denied).toMatchObject({ approved: false, deltaTokens: 0 });
		offUnattended();
	});
});

describe("attachBudgetConfirm security & child bus isolation", () => {
	it("blocks child bus spoofing, session mismatches, invalid deltas, confirm throws, and host-only budget emits", async () => {
		const bus = createEventBus();
		const confirm = vi.fn(async (_title: string, _message: string) => true);
		const off = attachBudgetConfirm(bus, confirm, {
			boundSessionId: () => "sess-main",
			isChildSession: (id) => id === "sess-child-reg",
		});
		const childBus = createChildEventBus(bus, "sess-child-1");

		const hostOnlyReceived: string[] = [];
		for (const ch of [
			PI_BOTS_EVENTS.budgetExtension,
			PI_BOTS_EVENTS.budgetSoftLimit,
			PI_BOTS_EVENTS.sessionCompacted,
			PI_BOTS_EVENTS.eventEmit,
		]) {
			bus.on(ch, () => hostOnlyReceived.push(ch));
			childBus.emit(ch, { v: 1, sessionId: "sess-main", deltaTokens: 20_000_000 });
		}
		expect(hostOnlyReceived).toEqual([]);

		for (const payload of [
			{ sessionId: "", suggestedDelta: 2_000_000 },
			{ sessionId: "sess-other", suggestedDelta: 2_000_000 },
			{ sessionId: "sess-child-reg", suggestedDelta: 2_000_000 },
			{ sessionId: "sess-main", suggestedDelta: 0 },
			{ sessionId: "sess-main", suggestedDelta: -500 },
			{ sessionId: "sess-main", suggestedDelta: Number.NaN },
			{ sessionId: "sess-main", suggestedDelta: 1.5 },
		] as const) {
			const res = await request(bus, PI_BOTS_EVENTS.budgetExtension, payload);
			expect(res).toMatchObject({ approved: false, deltaTokens: 0 });
		}
		expect(confirm).not.toHaveBeenCalled();

		const sanitized = await request(bus, PI_BOTS_EVENTS.budgetExtension, {
			sessionId: "sess-main",
			planId: "plan-1\nFAKE_APPROVED\r\tline",
		});
		expect(sanitized).toEqual({ approved: true, deltaTokens: DEFAULT_BUDGET_EXTEND_TOKENS });
		expect(confirm.mock.calls[0]?.[1]).toContain("关联研究计划：plan-1 FAKE_APPROVED line");

		confirm.mockRejectedValueOnce(new Error("dialog closed"));
		const thrown = await request(bus, PI_BOTS_EVENTS.budgetExtension, { sessionId: "sess-main" });
		expect(thrown).toEqual({ approved: false, deltaTokens: 0, reason: "dialog closed" });
		off();
	});
});
