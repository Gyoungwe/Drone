import type { QueueUpdateEvent } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";
import {
	isLocalSlashCommand,
	PendingQueueCoordinator,
	QUEUE_FULL_MESSAGE,
	type QueueableSession,
} from "./pending-queue";

function createFakeSession(sessionId = "s-1", sessionFile?: string) {
	let steering: string[] = [];
	let followUp: string[] = [];
	const events: QueueUpdateEvent[] = [];
	const syncedSnapshots: (readonly string[])[] = [];
	let nowTick = 1000;
	const emitSdk = () =>
		coordinator.observeSdkQueueUpdate(sessionId, {
			type: "queue_update",
			steering: [...steering],
			followUp: [...followUp],
		});
	const session: QueueableSession = {
		sessionId,
		sessionFile,
		getSteeringMessages: () => [...steering],
		getFollowUpMessages: () => [...followUp],
	};
	const steerCalls: { text: string; images?: unknown }[] = [];
	const followUpCalls: { text: string; images?: unknown }[] = [];
	const coordinator = new PendingQueueCoordinator({
		clearQueue: () => {
			const cleared = { steering: [...steering], followUp: [...followUp] };
			steering = [];
			followUp = [];
			emitSdk();
			return cleared;
		},
		steer: async (_s, text, images) => {
			steerCalls.push({ text, images });
			steering.push(text);
			emitSdk();
		},
		followUp: async (_s, text, images) => {
			followUpCalls.push({ text, images });
			followUp.push(text);
			emitSdk();
		},
		emitEvent: (_sid, event) => events.push(event),
		syncInbox: (_file, snapshot) => syncedSnapshots.push([...snapshot]),
		now: () => {
			nowTick += 10;
			return nowTick;
		},
	});
	return {
		session,
		coordinator,
		events,
		syncedSnapshots,
		steerCalls,
		followUpCalls,
		getSdkState: () => ({ steering: [...steering], followUp: [...followUp] }),
		pushFollowUpSdk: (text: string) => followUp.push(text),
		consumeFollowUpSdk: () => followUp.shift(),
	};
}

describe("PendingQueueCoordinator", () => {
	it("enforces the 3-item pending queue limit and returns a readable error on the 4th item", () => {
		const { coordinator } = createFakeSession();
		const q1 = coordinator.enqueue("s-1", { text: "first" });
		const q2 = coordinator.enqueue("s-1", { text: "second" });
		const q3 = coordinator.enqueue("s-1", { text: "third" });

		expect([q1.pendingOrder, q2.pendingOrder, q3.pendingOrder]).toEqual([0, 1, 2]);
		expect(coordinator.isFull("s-1")).toBe(true);
		expect(() => coordinator.enqueue("s-1", { text: "fourth" })).toThrow(QUEUE_FULL_MESSAGE);
	});

	it("exempts local slash commands and extension commands without misclassifying paths or unregistered commands", () => {
		const hasExt = (name: string) => name === "bot" || name === "custom-ext";
		expect(isLocalSlashCommand("/compact focus on methods", hasExt)).toBe(true);
		expect(isLocalSlashCommand("/compact\nfocus on methods", hasExt)).toBe(true);
		expect(isLocalSlashCommand("/bot status", hasExt)).toBe(true);
		expect(isLocalSlashCommand("/custom-ext run", hasExt)).toBe(true);
		expect(isLocalSlashCommand("/status", hasExt)).toBe(false);
		expect(isLocalSlashCommand("/Users/foo/bar.tsv", hasExt)).toBe(false);
		expect(isLocalSlashCommand("/skill:nature-figure", hasExt)).toBe(false);
		expect(isLocalSlashCommand("normal research question", hasExt)).toBe(false);
	});
});

describe("PendingQueueCoordinator actions", () => {
	it("supports steer and unsteer restoring original pendingOrder while rebuilding SDK queues without flicker", async () => {
		const { session, coordinator, events, syncedSnapshots, getSdkState, pushFollowUpSdk } = createFakeSession(
			"s-1",
			"/tmp/s-1.jsonl",
		);
		const a = coordinator.enqueue("s-1", { text: "msg-A" });
		pushFollowUpSdk("msg-A");
		const b = coordinator.enqueue("s-1", { text: "msg-B" });
		pushFollowUpSdk("msg-B");
		const c = coordinator.enqueue("s-1", { text: "msg-C" });
		pushFollowUpSdk("msg-C");

		// Steer middle item B -> moves to steering queue while keeping pendingOrder = 1
		const steered = await coordinator.applyAction(session, {
			sessionId: "s-1",
			itemId: b.id,
			action: "steer",
		});
		expect(steered.ok).toBe(true);
		expect(steered.pending.map((i) => `${i.kind}:${i.text}:${i.pendingOrder}`)).toEqual([
			"steer:msg-B:1",
			"followUp:msg-A:0",
			"followUp:msg-C:2",
		]);
		expect(getSdkState()).toEqual({ steering: ["msg-B"], followUp: ["msg-A", "msg-C"] });
		expect(events).toHaveLength(1);
		expect(syncedSnapshots.at(-1)).toEqual(["msg-B", "msg-A", "msg-C"]);

		// Unsteer B -> restores original position between A (0) and C (2)
		const unsteered = await coordinator.applyAction(session, {
			sessionId: "s-1",
			itemId: b.id,
			action: "unsteer",
		});
		expect(unsteered.ok).toBe(true);
		expect(unsteered.pending.map((i) => `${i.kind}:${i.text}:${i.pendingOrder}`)).toEqual([
			"followUp:msg-A:0",
			"followUp:msg-B:1",
			"followUp:msg-C:2",
		]);
		expect(getSdkState()).toEqual({ steering: [], followUp: ["msg-A", "msg-B", "msg-C"] });
		expect(a.pendingOrder).toBe(0);
		expect(c.pendingOrder).toBe(2);
	});
});

describe("PendingQueueCoordinator takeBack & delete", () => {
	it("supports takeBack and delete and rebuilds underlying SDK queues & inbox", async () => {
		const { session, coordinator, syncedSnapshots, getSdkState, pushFollowUpSdk } = createFakeSession(
			"s-1",
			"/tmp/s-1.jsonl",
		);
		const a = coordinator.enqueue("s-1", { text: "keep-me" });
		pushFollowUpSdk("keep-me");
		const b = coordinator.enqueue("s-1", { text: "take-me-back" });
		pushFollowUpSdk("take-me-back");
		const c = coordinator.enqueue("s-1", { text: "delete-me" });
		pushFollowUpSdk("delete-me");

		const taken = await coordinator.applyAction(session, {
			sessionId: "s-1",
			itemId: b.id,
			action: "takeBack",
		});
		expect(taken.ok).toBe(true);
		expect(taken.takenBackText).toBe("take-me-back");
		expect(taken.pending.map((i) => i.text)).toEqual(["keep-me", "delete-me"]);
		expect(getSdkState().followUp).toEqual(["keep-me", "delete-me"]);

		const deleted = await coordinator.applyAction(session, {
			sessionId: "s-1",
			itemId: c.id,
			action: "delete",
		});
		expect(deleted.ok).toBe(true);
		expect(deleted.takenBackText).toBeUndefined();
		expect(deleted.pending.map((i) => i.id)).toEqual([a.id]);
		expect(syncedSnapshots.at(-1)).toEqual(["keep-me"]);
	});
});

describe("PendingQueueCoordinator abort, projection & delivery", () => {
	it("returns both steering and followUp texts in order on clear (abort draft restore)", async () => {
		const { session, coordinator, events, pushFollowUpSdk } = createFakeSession("s-1", "/tmp/s-1.jsonl");
		coordinator.enqueue("s-1", { text: "follow-1" });
		pushFollowUpSdk("follow-1");
		const second = coordinator.enqueue("s-1", { text: "steer-now" });
		pushFollowUpSdk("steer-now");
		await coordinator.applyAction(session, { sessionId: "s-1", itemId: second.id, action: "steer" });

		const cleared = coordinator.clear(session);
		expect(cleared).toEqual({ steering: ["steer-now"], followUp: ["follow-1"] });
		expect(coordinator.list("s-1")).toEqual([]);
		expect(events.at(-1)?.pendingMessages).toEqual([]);
	});

	it("projects only attachmentCount without leaking base64 image payloads", () => {
		const { coordinator } = createFakeSession();
		const item = coordinator.enqueue("s-1", {
			text: "check this plot",
			images: [
				{ data: "BASE64_SECRET_IMAGE_1", mimeType: "image/png" },
				{ data: "BASE64_SECRET_IMAGE_2", mimeType: "image/jpeg" },
			],
		});
		expect(item.attachmentCount).toBe(2);
		expect("images" in item).toBe(false);
		expect(JSON.stringify(coordinator.list("s-1"))).not.toContain("BASE64_SECRET_IMAGE");
	});

	it("drops delivered items cleanly when SDK queue_update or agent_settled reconciles", async () => {
		const { session, coordinator, events, pushFollowUpSdk } = createFakeSession();
		const a = coordinator.enqueue("s-1", { text: "first" });
		pushFollowUpSdk("first");
		const b = coordinator.enqueue("s-1", { text: "second" });
		pushFollowUpSdk("second");
		await coordinator.applyAction(session, { sessionId: "s-1", itemId: a.id, action: "steer" });

		// Simulate SDK delivering the steered message
		const afterDelivery = coordinator.observeSdkQueueUpdate("s-1", {
			type: "queue_update",
			steering: [],
			followUp: ["second"],
		});
		expect(afterDelivery?.pendingMessages?.map((i) => i.id)).toEqual([b.id]);

		// Simulate agent_settled with empty SDK queues
		const emptySession: QueueableSession = {
			sessionId: "s-1",
			getSteeringMessages: vi.fn(() => []),
			getFollowUpMessages: vi.fn(() => []),
		};
		coordinator.reconcileSettled(emptySession);
		expect(coordinator.list("s-1")).toEqual([]);
		expect(events.at(-1)?.pendingMessages).toEqual([]);
	});
});

describe("PendingQueueCoordinator images, races & error recovery", () => {
	it("preserves image attachments when rebuilding SDK queues across steer, unsteer, and delete", async () => {
		const { session, coordinator, steerCalls, followUpCalls, pushFollowUpSdk } = createFakeSession();
		const img = { data: "IMG_BASE64", mimeType: "image/png" };
		const a = coordinator.enqueue("s-1", { text: "plot A", images: [img] });
		pushFollowUpSdk("plot A");
		const b = coordinator.enqueue("s-1", { text: "plot B" });
		pushFollowUpSdk("plot B");

		await coordinator.applyAction(session, { sessionId: "s-1", itemId: a.id, action: "steer" });
		expect(steerCalls.at(-1)).toEqual({
			text: "plot A",
			images: [{ type: "image", data: "IMG_BASE64", mimeType: "image/png" }],
		});

		await coordinator.applyAction(session, { sessionId: "s-1", itemId: a.id, action: "unsteer" });
		expect(followUpCalls.find((c) => c.text === "plot A")?.images).toEqual([
			{ type: "image", data: "IMG_BASE64", mimeType: "image/png" },
		]);

		await coordinator.applyAction(session, { sessionId: "s-1", itemId: b.id, action: "delete" });
		expect(followUpCalls.at(-1)).toEqual({
			text: "plot A",
			images: [{ type: "image", data: "IMG_BASE64", mimeType: "image/png" }],
		});
	});

	it("does not re-inject an already-consumed message on steer/takeBack", async () => {
		const { session, coordinator, getSdkState, pushFollowUpSdk, consumeFollowUpSdk } = createFakeSession();
		const a = coordinator.enqueue("s-1", { text: "already-consumed" });
		pushFollowUpSdk("already-consumed");
		const b = coordinator.enqueue("s-1", { text: "still-waiting" });
		pushFollowUpSdk("still-waiting");

		consumeFollowUpSdk();
		const steered = await coordinator.applyAction(session, {
			sessionId: "s-1",
			itemId: b.id,
			action: "steer",
		});
		expect(steered.ok).toBe(true);
		expect(getSdkState()).toEqual({ steering: ["still-waiting"], followUp: [] });

		const missing = await coordinator.applyAction(session, {
			sessionId: "s-1",
			itemId: a.id,
			action: "takeBack",
		});
		expect(missing.ok).toBe(false);
	});
});

describe("PendingQueueCoordinator rebuild error recovery", () => {
	it("reconciles state and broadcasts real SDK queues when rebuild throws", async () => {
		let sdkSteering: string[] = [];
		let sdkFollowUp = ["m1", "m2"];
		const errEvents: QueueUpdateEvent[] = [];
		const errCoord = new PendingQueueCoordinator({
			clearQueue: () => {
				const out = { steering: [...sdkSteering], followUp: [...sdkFollowUp] };
				sdkSteering = [];
				sdkFollowUp = [];
				return out;
			},
			steer: async () => {
				throw new Error("session stopped");
			},
			followUp: async (_s, text) => {
				sdkFollowUp.push(text);
			},
			emitEvent: (_sid, ev) => errEvents.push(ev),
		});
		const errSession: QueueableSession = {
			sessionId: "s-err",
			getSteeringMessages: () => [...sdkSteering],
			getFollowUpMessages: () => [...sdkFollowUp],
		};
		const m1 = errCoord.enqueue("s-err", { text: "m1" });
		errCoord.enqueue("s-err", { text: "m2" });
		const res = await errCoord.applyAction(errSession, {
			sessionId: "s-err",
			itemId: m1.id,
			action: "steer",
		});
		expect(res.ok).toBe(false);
		expect(res.reason).toContain("session stopped");
		expect(errCoord.list("s-err")).toEqual([]);
		expect(errEvents.at(-1)?.pendingMessages).toEqual([]);
	});
});
