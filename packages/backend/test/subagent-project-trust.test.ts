import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SubagentDefinition } from "../src/tools/subagent/agents";
import { makeSubagentTool } from "../src/tools/subagent/tool";

// T690: project subagent definitions follow Pi's project trust instead of a separate question.
const project = join("/tmp", "drone-trust-project");
const projectAgent: SubagentDefinition = {
	name: "helper",
	description: "project helper",
	tools: ["read"],
	systemPrompt: "help",
	source: "project",
	path: join(project, ".pi", "agents", "helper.md"),
};

function harness(trusted: boolean) {
	const discover = vi.fn(async (_cwd: string, options: { projectTrusted: boolean }) =>
		options.projectTrusted ? [projectAgent] : [],
	);
	const confirm = vi.fn(async () => true);
	const tool = makeSubagentTool({
		discover,
		getModelRuntime: async () => {
			throw new Error("no model in this test");
		},
		getSubagentModel: async () => undefined,
		gate: {} as never,
		traces: {} as never,
	});
	const ctx = {
		cwd: project,
		hasUI: true,
		ui: { confirm },
		isProjectTrusted: () => trusted,
		sessionManager: { getSessionId: () => "parent" },
	};
	const run = (params: Record<string, unknown>) =>
		tool.execute("call", params as never, undefined, undefined, ctx as never);
	return { discover, confirm, run };
}

describe("project subagent definitions and project trust", () => {
	it("uses a trusted project's definitions without asking", async () => {
		const { discover, confirm, run } = harness(true);
		const result = await run({ agent: "helper", task: "look" });
		expect(discover).toHaveBeenCalledWith(project, { projectTrusted: true });
		expect(confirm).not.toHaveBeenCalled();
		// It got past discovery and confirmation and failed only at the (absent) model.
		expect(JSON.stringify(result.content)).toContain("no model in this test");
	});

	it("does not load an untrusted project's definitions", async () => {
		const { discover, confirm, run } = harness(false);
		await expect(run({ agent: "helper", task: "look" })).rejects.toThrow('Unknown subagent agent "helper"');
		expect(discover).toHaveBeenCalledWith(project, { projectTrusted: false });
		expect(confirm).not.toHaveBeenCalled();
	});

	it("does not carry the session's trust to another directory", async () => {
		const { discover, run } = harness(true);
		const other = join("/tmp", "drone-trust-other");
		await expect(run({ agent: "helper", task: "look", cwd: other })).rejects.toThrow(
			"Unknown subagent agent",
		);
		expect(discover).toHaveBeenCalledWith(other, { projectTrusted: false });
	});
});
