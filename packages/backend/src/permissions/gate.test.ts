import { expect, it, vi } from "vitest";
import { PermissionGate } from "./gate";

it("fails closed immediately for ordinary confirmation when no UI request handler exists", async () => {
	const publish = vi.fn();
	const gate = new PermissionGate(publish, undefined, () => false);
	gate.bindSession("parent-session");

	await expect(gate.confirm("ssh: hpc routine", "Routine command", { kind: "command" })).resolves.toBe(false);
	await expect(
		gate.confirm("ssh: hpc irreversible", "Irreversible command", {
			kind: "command",
			explicit: true,
			sessionOnly: true,
		}),
	).resolves.toBe(false);
	expect(publish).not.toHaveBeenCalled();
	expect(gate.listPending()).toEqual([]);
	gate.dispose();
});

it("honors an existing session approval after the UI handler disappears", async () => {
	let hasUi = true;
	const requests: string[] = [];
	const gate = new PermissionGate(
		(request) => requests.push(request.title),
		undefined,
		() => hasUi,
	);
	gate.bindSession("parent-session");

	const first = gate.confirm("ssh:user@hpc:22:routine", "First routine command", { kind: "command" });
	gate.respond(gate.listPending()[0]?.id ?? "", "allowSession");
	await expect(first).resolves.toBe(true);
	const always = gate.confirm("bash: remembered*", "First remembered command", { kind: "command" });
	gate.respond(gate.listPending()[0]?.id ?? "", "allowAlways");
	await expect(always).resolves.toBe(true);
	hasUi = false;

	await expect(
		gate.confirm("ssh:user@hpc:22:routine", "Another routine command", {
			kind: "command",
			sessionOnly: true,
		}),
	).resolves.toBe(true);
	await expect(
		gate.confirm("bash: remembered*", "Second remembered command", { kind: "command" }),
	).resolves.toBe(true);
	await expect(gate.confirm("ssh:other@hpc:22:routine", "Different user", { kind: "command" })).resolves.toBe(
		false,
	);
	expect(requests).toEqual(["ssh:user@hpc:22:routine", "bash: remembered*"]);
	gate.dispose();
});

it("cancelPending resolves pending confirms false, notifies onCanceled, and preserves sessionAllowed", async () => {
	const canceled: Array<{ sessionId: string; requestId: string; answered: boolean }> = [];
	const gate = new PermissionGate(
		() => undefined,
		(res) => canceled.push({ sessionId: res.sessionId, requestId: res.requestId, answered: res.answered }),
	);
	gate.bindSession("s-cancel");

	const allowed = gate.confirm("bash: ls", "List", { kind: "command" });
	gate.respond(gate.listPending()[0]?.id ?? "", "allowSession");
	expect(await allowed).toBe(true);

	const pending = gate.confirm("bash: rm -rf /tmp/x", "Remove", { kind: "command" });
	expect(gate.listPending()).toHaveLength(1);
	const reqId = gate.listPending()[0]?.id ?? "";

	expect(gate.cancelPending()).toBe(1);
	expect(await pending).toBe(false);
	expect(gate.listPending()).toHaveLength(0);
	expect(canceled).toEqual([{ sessionId: "s-cancel", requestId: reqId, answered: false }]);
	// Session allowlist remains intact after cancelPending.
	await expect(gate.confirm("bash: ls", "List again", { kind: "command" })).resolves.toBe(true);
	gate.dispose();
});
