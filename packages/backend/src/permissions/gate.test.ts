import { expect, it, vi } from "vitest";
import { PermissionGate } from "./gate";

it("fails closed immediately for ordinary confirmation when no UI request handler exists", async () => {
	const publish = vi.fn();
	const gate = new PermissionGate(publish, undefined, () => false);
	gate.bindSession("parent-session");

	await expect(gate.confirm("ssh: hpc routine", "Routine command", { kind: "command" })).resolves.toBe(false);
	expect(publish).not.toHaveBeenCalled();
	expect(gate.listPending()).toEqual([]);
	gate.dispose();
});
