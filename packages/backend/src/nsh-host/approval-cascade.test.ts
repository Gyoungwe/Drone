import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { ApprovalService } from "../services/approvals";
import { bridgeBackendEvents, mapPermissionRequest } from "./events-bridge";
import { createOpsHandlers } from "./handlers/ops";
import { createSessionTelemetryCollector } from "./handlers/session-telemetry";
import { readSessionTelemetry } from "./handlers/session-telemetry-store";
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

it("maps command and sessionOnly destructive MCP requests to high risk while keeping ordinary other requests medium", () => {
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
			id: "p-mcp-destructive",
			sessionId: "s",
			title: "mcp__tooluniverse__execute_tool",
			message: "MCP tool is marked destructive",
			kind: "other",
			sessionOnly: true,
		}),
	).toMatchObject({ action: "other", risk: "high", sessionOnly: true });

	expect(
		mapPermissionRequest({
			id: "p-mcp-ordinary",
			sessionId: "s",
			title: "mcp__zotero__search",
			message: "Custom ask rule",
			kind: "other",
		}),
	).toMatchObject({ action: "other", risk: "medium" });
});

it("never leaks session cascade across sessions, different tools, or explicit requests, and rejects stale re-clicks cleanly", async () => {
	const { approvals, gate, emitted, approveAction, detach } = createApprovalHostFixture();
	const otherGate = approvals.createGate();
	otherGate.bindSession("sess-cascade-2");
	approvals.register("sess-cascade-2", otherGate);
	try {
		const title = "mcp__tooluniverse__execute_tool";
		const s1A = gate.confirm(title, "s1 call A", { kind: "other", sessionOnly: true });
		const s1B = gate.confirm(title, "s1 call B", { kind: "other", sessionOnly: true });
		const s1OtherTool = gate.confirm("mcp__other__tool", "different tool", {
			kind: "other",
			sessionOnly: true,
		});
		const s1Explicit = gate.confirm(title, "tainted/explicit call", {
			kind: "other",
			explicit: true,
			sessionOnly: true,
		});
		const s2SameTitle = otherGate.confirm(title, "other session call", {
			kind: "other",
			sessionOnly: true,
		});

		const pendingBefore = approvals.listPending();
		expect(pendingBefore).toHaveLength(5);
		const [idA, idB, idOtherTool, idExplicit, idS2] = pendingBefore.map((req) => req.id);

		await approveAction(idA, "session");
		expect(await Promise.all([s1A, s1B])).toEqual([true, true]);

		// Cross-tool, explicit, and cross-session requests MUST remain pending.
		expect(approvals.listPending().map((req) => req.id)).toEqual([idOtherTool, idExplicit, idS2]);

		// Re-clicking an already-cascaded requestId fails closed with NOT_FOUND and emits no extra event.
		await expect(approveAction(idB, "once")).rejects.toMatchObject({ code: "NOT_FOUND" });
		const resolvedAfterCascade = emitted.filter((e) => e.type === "permission_resolved");
		expect(resolvedAfterCascade).toEqual([
			{ type: "permission_resolved", requestId: idA, decision: "session" },
			{ type: "permission_resolved", requestId: idB, decision: "session" },
		]);

		// Cleanly resolve remaining isolated requests.
		await approveAction(idOtherTool, "deny");
		await approveAction(idExplicit, "deny");
		await approveAction(idS2, "deny");
		expect(await Promise.all([s1OtherTool, s1Explicit, s2SameTitle])).toEqual([false, false, false]);
	} finally {
		detach();
		approvals.dispose();
	}
});

it("snapshots cascaded IDs before notifying observers so re-entrant aborts never double-emit with wrong decision", async () => {
	const approvals = new ApprovalService();
	const unsubReq = approvals.onRequest(() => undefined);
	const gate = approvals.createGate();
	gate.bindSession("sess-reentrant");
	approvals.register("sess-reentrant", gate);

	const abortOther = new AbortController();
	const observed: Array<{ requestId: string; answered: boolean; answer?: string }> = [];
	const unsub = approvals.onResolved((res) => {
		observed.push({ requestId: res.requestId, answered: res.answered, answer: res.answer });
		if (observed.length === 1) abortOther.abort();
	});
	try {
		const p1 = gate.confirm("mcp__tooluniverse__execute_tool", "c1", { kind: "other", sessionOnly: true });
		const p2 = gate.confirm(
			"mcp__other__tool",
			"c2",
			{ kind: "other", sessionOnly: true },
			abortOther.signal,
		);
		const [id1, id2] = approvals.listPending().map((req) => req.id);
		if (!id1 || !id2) throw new Error("Expected two pending approval IDs");

		approvals.respond(id1, "allowSession");
		expect(await p1).toBe(true);
		expect(await p2).toBe(false);
		expect(observed).toEqual([
			{ requestId: id1, answered: true, answer: "allowSession" },
			{ requestId: id2, answered: false, answer: undefined },
		]);
	} finally {
		unsub();
		unsubReq();
		approvals.dispose();
	}
});

it("accurately counts deny, once, and cascaded session approvals in session telemetry without duplicate inflation", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-cascade-tel-"));
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession("sess-tel-cascade");
	approvals.register("sess-tel-cascade", gate);

	const collector = createSessionTelemetryCollector(agentDir);
	const detachTel = collector.attach({ approvals } as unknown as Partial<BackendServices>);
	const emitted: DroneEvent[] = [];
	const detachBridge = bridgeBackendEvents({ approvals } as unknown as Partial<BackendServices>, (e) =>
		emitted.push(e),
	);
	const handlers = createOpsHandlers({
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: { approvals } as unknown as Partial<BackendServices>,
		emitEvent: (e) => emitted.push(e),
		telemetry: collector,
	});
	const approveAction = handlers["ops.approveAction"];
	if (!approveAction) throw new Error("Missing ops.approveAction handler");

	try {
		const pDeny = gate.confirm("mcp__a__tool", "deny call", { kind: "other", sessionOnly: true });
		const [idDeny] = approvals.listPending().map((r) => r.id);
		await approveAction(idDeny, "deny");
		expect(await pDeny).toBe(false);

		const pOnce = gate.confirm("mcp__b__tool", "once call", { kind: "other", sessionOnly: true });
		const [idOnce] = approvals.listPending().map((r) => r.id);
		await approveAction(idOnce, "once");
		expect(await pOnce).toBe(true);

		const cascaded = Array.from({ length: 4 }, (_, i) =>
			gate.confirm("mcp__tooluniverse__execute_tool", `batch ${i}`, { kind: "other", sessionOnly: true }),
		);
		const batchIds = approvals.listPending().map((r) => r.id);
		const firstBatchId = batchIds[0];
		const secondBatchId = batchIds[1];
		if (!firstBatchId || !secondBatchId) throw new Error("Expected four pending batch IDs");
		await approveAction(firstBatchId, "session");
		expect(await Promise.all(cascaded)).toEqual([true, true, true, true]);

		// Stale re-click and duplicate telemetry delivery must NOT inflate counts.
		await expect(approveAction(secondBatchId, "once")).rejects.toMatchObject({ code: "NOT_FOUND" });
		collector.recordPermissionResolved("sess-tel-cascade", secondBatchId, true);

		collector.flush("sess-tel-cascade");
		const rec = readSessionTelemetry(agentDir, "sess-tel-cascade");
		expect(rec?.confirmations).toMatchObject({
			totalPrompts: 6,
			approvedCount: 5,
			rejectedCount: 1,
		});
	} finally {
		detachBridge();
		detachTel();
		collector.dispose();
		approvals.dispose();
		rmSync(agentDir, { recursive: true, force: true });
	}
});
