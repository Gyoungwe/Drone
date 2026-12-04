import { resolvePackageHarnessUnits } from "@gyoungwe/drone-harness";
import { describe, expect, it } from "vitest";
import { buildSessionCustomTools } from "../src/session-engine/extensions";

const baseDeps = {
	runtime: {},
	traces: { recordCustom: () => undefined },
	getModelRuntime: async () => ({}),
	getSubagentModel: async () => undefined,
	onEvent: () => undefined,
	setMcpStatus: () => undefined,
};

function toolNames(harness?: Record<string, boolean>) {
	return buildSessionCustomTools({ ...baseDeps, harness } as any).map((tool) => tool.name);
}

describe("harness unit switches", () => {
	it("registers no retired host tools when recall is disabled", () => {
		const names = toolNames({ recall: false });
		expect(names).not.toContain("harness_recall");
		expect(names).not.toContain("ask_user");
		expect(names).not.toContain("set_status");
	});

	it.each(["context", "guard", "delivery"] as const)("disables only the selected %s package unit", (unit) => {
		const { units } = resolvePackageHarnessUnits({ [unit]: false });
		expect(units[unit]).toBe(false);
		for (const other of ["context", "guard", "delivery"] as const) {
			if (other !== unit) expect(units[other]).toBe(true);
		}
	});
});
