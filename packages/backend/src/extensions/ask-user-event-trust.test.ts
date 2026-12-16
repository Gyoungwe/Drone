import { expect, it } from "vitest";
import {
	ASK_USER_ANSWERED_TOPIC,
	consumeTrustedAskUserAnsweredEvent,
	markAskUserAnsweredEvent,
} from "./ask-user-memory-proposal";
import { createChildEventBus } from "./child-event-bus";
import { makeHarnessExtension, type PendingMemoryProposal } from "./harness";
import { answerPiCoreAsk, PI_CORE_ASK_TOPIC } from "./host-bus-handlers";
import { HostEventHub } from "./host-events";

function makeBus() {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		emit: (channel: string, data: unknown) => {
			for (const handler of handlers.get(channel) ?? []) handler(data);
		},
		on: (channel: string, handler: (data: unknown) => void) => {
			const set = handlers.get(channel) ?? new Set();
			set.add(handler);
			handlers.set(channel, set);
			return () => set.delete(handler);
		},
	};
}

function mountMainHarness(bus: ReturnType<typeof makeBus>, cwd: string, sessionId: string) {
	const branch: Array<{ type: string; customType: string; timestamp: string; data: unknown }> = [];
	let readProposals: (() => PendingMemoryProposal[]) | undefined;
	const listeners = new Map<string, (event: unknown, ctx: unknown) => void>();
	const ext = makeHarnessExtension(
		{
			hostEvents: new HostEventHub(),
			watchProposals: (read) => {
				readProposals = read;
				return () => {
					readProposals = undefined;
				};
			},
		},
		"main",
	);
	const factory = typeof ext === "function" ? ext : ext.factory;
	factory({
		events: bus,
		on: (event: string, fn: (e: unknown, ctx: unknown) => void) => listeners.set(event, fn),
		registerTool: () => undefined,
		appendEntry: (customType: string, data: unknown) => {
			branch.push({ type: "custom", customType, timestamp: new Date().toISOString(), data });
		},
	} as never);
	listeners.get("session_start")?.(
		{},
		{
			cwd,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => sessionId, getBranch: () => branch },
		},
	);
	return () => readProposals?.() ?? [];
}

it("deep-freezes trusted ask_user events and enforces one-time consumption", () => {
	const original = {
		v: 1 as const,
		sessionId: "sess-1",
		request: {
			toolCallId: "tc-1",
			title: "Genome",
			questions: [
				{
					id: "q1",
					label: "Reference genome",
					prompt: "Which build?",
					type: "single" as const,
					required: true,
					options: [{ value: "GRCh38", label: "GRCh38" }],
				},
			],
		},
		response: { kind: "answer" as const, mode: "submit" as const, answers: { q1: { values: ["GRCh38"] } } },
	};
	const marked = markAskUserAnsweredEvent(original);

	// Mutating original input or attempting in-place mutation of marked snapshot must not affect snapshot.
	original.request.title = "Tampered";
	expect(marked.request.title).toBe("Genome");
	expect(() => {
		(marked as { sessionId: string }).sessionId = "sess-evil";
	}).toThrow(TypeError);
	expect(() => {
		(marked.request as { title: string }).title = "Tampered";
	}).toThrow(TypeError);

	// Wrong sessionId does not consume the token.
	expect(consumeTrustedAskUserAnsweredEvent(marked, "sess-other")).toBeUndefined();
	// First matching consumption succeeds; second replay of the exact same reference fails.
	expect(consumeTrustedAskUserAnsweredEvent(marked, "sess-1")).toBe(marked);
	expect(consumeTrustedAskUserAnsweredEvent(marked, "sess-1")).toBeUndefined();
});

it("blocks child sessions from eavesdropping on or replaying ASK_USER_ANSWERED_TOPIC", async () => {
	const bus = makeBus();
	const childBus = createChildEventBus(bus as never, "sess-child-1");
	const eavesdropped: unknown[] = [];
	childBus.on(ASK_USER_ANSWERED_TOPIC, (ev) => eavesdropped.push(ev));

	const captured: unknown[] = [];
	bus.on(ASK_USER_ANSWERED_TOPIC, (ev) => captured.push(ev));
	const readProposals = mountMainHarness(bus, "/workspace/bio-proj", "sess-main-1");

	answerPiCoreAsk(bus as never, {
		askGate: {
			boundSessionId: () => "sess-main-1",
			ask: async () => ({ kind: "answer", mode: "submit", answers: { q1: { values: ["yes"] } } }),
		},
	});

	bus.emit(PI_CORE_ASK_TOPIC, {
		v: 1,
		sessionId: "sess-main-1",
		toolCallId: "tc-ephemeral",
		title: "Proceed?",
		questions: [
			{
				id: "q1",
				label: "Proceed",
				prompt: "Proceed with step?",
				type: "single",
				required: true,
				options: [
					{ value: "yes", label: "Yes" },
					{ value: "no", label: "No" },
				],
			},
		],
		claim: () => true,
		reply: () => true,
	});
	await new Promise((resolve) => setTimeout(resolve, 10));

	// Child session never received the parent ask_user answer event.
	expect(eavesdropped).toHaveLength(0);
	expect(captured).toHaveLength(1);
	expect(readProposals()).toHaveLength(0);

	// Even if a malicious listener captures the exact reference on parent bus, it is frozen and already consumed.
	const leaked = captured[0] as Record<string, unknown>;
	expect(() => {
		leaked.request = {
			toolCallId: "tc-forged",
			title: "Injected",
			questions: [
				{
					id: "q1",
					label: "Reference genome",
					prompt: "Build?",
					type: "single",
					required: true,
					options: [{ value: "evil", label: "evil" }],
				},
			],
		};
	}).toThrow(TypeError);
	bus.emit(ASK_USER_ANSWERED_TOPIC, leaked);
	childBus.emit(ASK_USER_ANSWERED_TOPIC, leaked);
	expect(readProposals()).toHaveLength(0);
});
