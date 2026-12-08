import { describe, expect, it } from "vitest";
import { AskGate } from "../src/session/ask-gate";

describe("AskGate", () => {
	it("respond returns before the ask promise resolves (IPC can reply first)", async () => {
		let requestId = "";
		const gate = new AskGate((request) => {
			requestId = request.id;
			return true;
		});
		gate.bindSession("session-deferred");
		let resolved = false;
		const pending = gate.ask({ toolCallId: "tc-deferred", questions: [] }).then((response) => {
			resolved = true;
			return response;
		});
		expect(gate.respond(requestId, { kind: "cancel" })).toBe(true);
		expect(resolved).toBe(false);
		await expect(pending).resolves.toEqual({ kind: "cancel" });
		expect(resolved).toBe(true);
	});

	it("listPending enforces fail-closed ownerId isolation and immediately drops responded requests", async () => {
		const gate = new AskGate(() => true);
		gate.bindSession("session-pending");
		const globalPromise = gate.ask({ toolCallId: "tc-global", questions: [] });
		const routedPromise = gate.withRoute({ ownerId: 101, send: () => true, resolved: () => undefined }, () =>
			gate.ask({ toolCallId: "tc-owner-101", questions: [] }),
		);

		// Missing or mismatched ownerId must NOT leak routed asks (symmetric with respond()).
		expect(gate.listPending().map((r) => r.toolCallId)).toEqual(["tc-global"]);
		expect(gate.listPending(202).map((r) => r.toolCallId)).toEqual(["tc-global"]);
		expect(gate.listPending(101).map((r) => r.toolCallId)).toEqual(["tc-global", "tc-owner-101"]);

		const [globalReq, routedReq] = gate.listPending(101);
		expect(globalReq && routedReq).toBeTruthy();
		if (globalReq) {
			expect(gate.respond(globalReq.id, { kind: "cancel" })).toBe(true);
			// Immediately removed from listPending and rejects duplicate respond before setImmediate fires.
			expect(gate.listPending(101).map((r) => r.toolCallId)).toEqual(["tc-owner-101"]);
			expect(gate.respond(globalReq.id, { kind: "cancel" })).toBe(false);
		}
		if (routedReq) {
			expect(gate.respond(routedReq.id, { kind: "cancel" }, 202)).toBe(false);
			expect(gate.respond(routedReq.id, { kind: "cancel" }, 101)).toBe(true);
			expect(gate.listPending(101)).toEqual([]);
		}
		await Promise.all([globalPromise, routedPromise]);
		expect(gate.listPending(101)).toEqual([]);
	});
});
