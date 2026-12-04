import { resolvePackageHarnessUnits } from "@gyoungwe/drone-harness";
import { describe, expect, it } from "vitest";
import { buildSessionCustomTools } from "../src/session-engine/extensions";

const baseDeps = {
	runtime: {},
	traces: { recordCustom: () => undefined },
	webFetch: false,
	subagentPreferBuiltin: false,
	getModelRuntime: async () => ({}),
	getSubagentModel: async () => undefined,
	onEvent: () => undefined,
	setMcpStatus: () => undefined,
};

const gate = { confirm: async () => true } as any;
const askGate = { ask: async () => "" } as any;

function toolNames(harness?: Record<string, boolean>) {
	return buildSessionCustomTools({ ...baseDeps, harness } as any, gate, askGate).map((tool) => tool.name);
}

describe("harness unit switches", () => {
	it("keeps host-owned UI tools when recall is disabled", () => {
		const names = toolNames({ recall: false });
		expect(names).not.toContain("harness_recall");
		expect(names).toContain("ask_user");
		expect(names).toContain("set_status");
	});

	it.each(["context", "guard", "delivery"] as const)("disables only the selected %s package unit", (unit) => {
		const { units } = resolvePackageHarnessUnits({ [unit]: false });
		expect(units[unit]).toBe(false);
		for (const other of ["context", "guard", "delivery"] as const) {
			if (other !== unit) expect(units[other]).toBe(true);
		}
	});
});
