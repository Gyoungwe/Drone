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
