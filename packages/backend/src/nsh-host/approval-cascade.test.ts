import { expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { ApprovalService } from "../services/approvals";
import { bridgeBackendEvents, mapPermissionRequest } from "./events-bridge";
import { createOpsHandlers } from "./handlers/ops";
import type { DroneEvent } from "./types";

function createApprovalHostFixture() {
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession("sess-cascade-1");
	approvals.register("sess-cascade-1", gate);

	const emitted: DroneEvent[] = [];
	const emit = (event: DroneEvent) => emitted.push(event);
	const backend = { approvals } as unknown as Partial<BackendServices>;
	const detach = bridgeBackendEvents(backend, emit);
	const handlers = createOpsHandlers({
		agentDir: "/tmp/agent-cascade-test",
		defaultCwd: "/tmp/proj-cascade-test",
		workspaceRoots: new Set(["/tmp/proj-cascade-test"]),
		backend,
		emitEvent: emit,
	});
	const approveAction = handlers["ops.approveAction"];
	if (!approveAction) throw new Error("Missing ops.approveAction handler");
	return { approvals, gate, emitted, approveAction, detach };
}

it("resolves all 9 concurrent same-title MCP approvals and broadcasts permission_resolved once for every requestId", async () => {
	const { approvals, gate, emitted, approveAction, detach } = createApprovalHostFixture();
	try {
		const title = "mcp__tooluniverse__execute_tool";
		const promises = Array.from({ length: 9 }, (_, i) =>
			gate.confirm(
				title,
				`MCP tool ${title} is marked destructive (destructiveHint=true) and requires session-scoped human approval.\n\n{"idx":${i}}`,
				{ kind: "other", sessionOnly: true },
			),
		);
		const pending = approvals.listPending();
		expect(pending).toHaveLength(9);
		const ids = pending.map((req) => req.id);

		const reqEvents = emitted.filter(
			(e): e is Extract<DroneEvent, { type: "permission_request" }> => e.type === "permission_request",
		);
		expect(reqEvents).toHaveLength(9);
		for (const ev of reqEvents) {
			expect(ev.request.action).toBe("other");
			expect(ev.request.action).not.toBe("command");
			expect(ev.request.subject).toBe(title);
			expect(ev.request.sessionOnly).toBe(true);
		}

		await approveAction(ids[0], "session");

		expect(await Promise.all(promises)).toEqual(Array(9).fill(true));
		expect(approvals.listPending()).toEqual([]);

		const resolvedEvents = emitted.filter(
			(e): e is Extract<DroneEvent, { type: "permission_resolved" }> => e.type === "permission_resolved",
		);
		expect(resolvedEvents).toHaveLength(9);
		expect(resolvedEvents.map((e) => e.requestId)).toEqual(ids);
		expect(new Set(resolvedEvents.map((e) => e.requestId)).size).toBe(9);
		for (const ev of resolvedEvents) {
			expect(ev.decision).toBe("session");
		}
	} finally {
		detach();
		approvals.dispose();
	}
});

it("keeps single once/deny scoped to the clicked requestId without leaking or duplicating events", async () => {
	const { approvals, gate, emitted, approveAction, detach } = createApprovalHostFixture();
	try {
		const title = "mcp__tooluniverse__execute_tool";
		const p1 = gate.confirm(title, "call 1", { kind: "other", sessionOnly: true });
		const p2 = gate.confirm(title, "call 2", { kind: "other", sessionOnly: true });
		const p3 = gate.confirm(title, "call 3", { kind: "other", sessionOnly: true });
		const [id1, id2, id3] = approvals.listPending().map((req) => req.id);

		await approveAction(id1, "once");
		expect(await p1).toBe(true);
		expect(approvals.listPending().map((req) => req.id)).toEqual([id2, id3]);

		await approveAction(id2, "deny");
		expect(await p2).toBe(false);
		expect(approvals.listPending().map((req) => req.id)).toEqual([id3]);

		await approveAction(id3, "once");
		expect(await p3).toBe(true);
		expect(approvals.listPending()).toEqual([]);

		const resolvedEvents = emitted.filter(
			(e): e is Extract<DroneEvent, { type: "permission_resolved" }> => e.type === "permission_resolved",
		);
		expect(resolvedEvents).toEqual([
			{ type: "permission_resolved", requestId: id1, decision: "once" },
			{ type: "permission_resolved", requestId: id2, decision: "deny" },
			{ type: "permission_resolved", requestId: id3, decision: "once" },
		]);
	} finally {
		detach();
		approvals.dispose();
	}
});

it("maps command kind to high-risk command action and other kind to non-command action", () => {
	expect(
		mapPermissionRequest({
			id: "p-cmd",
			sessionId: "s",
			title: "bash: rm -rf build",
			message: "destructive",
			kind: "command",
			sessionOnly: true,
		}),
	).toMatchObject({ action: "command", risk: "high", sessionOnly: true });

	expect(
		mapPermissionRequest({
			id: "p-mcp",
			sessionId: "s",
			title: "mcp__tooluniverse__execute_tool",
			message: "MCP tool is marked destructive",
			kind: "other",
			sessionOnly: true,
		}),
	).toMatchObject({ action: "other", risk: "medium", sessionOnly: true });
});
