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

	it("listPending returns active requests filtered by ownerId and removes resolved ones", async () => {
		const gate = new AskGate(() => true);
		gate.bindSession("session-pending");
		const globalPromise = gate.ask({ toolCallId: "tc-global", questions: [] });
		const routedPromise = gate.withRoute({ ownerId: 101, send: () => true, resolved: () => undefined }, () =>
			gate.ask({ toolCallId: "tc-owner-101", questions: [] }),
		);

		expect(gate.listPending().map((r) => r.toolCallId)).toEqual(["tc-global", "tc-owner-101"]);
		expect(gate.listPending(101).map((r) => r.toolCallId)).toEqual(["tc-global", "tc-owner-101"]);
		expect(gate.listPending(202).map((r) => r.toolCallId)).toEqual(["tc-global"]);

		const [globalReq, routedReq] = gate.listPending();
		expect(globalReq && routedReq).toBeTruthy();
		if (globalReq) gate.respond(globalReq.id, { kind: "cancel" });
		if (routedReq) gate.respond(routedReq.id, { kind: "cancel" }, 101);
		await Promise.all([globalPromise, routedPromise]);
		expect(gate.listPending()).toEqual([]);
	});
});
