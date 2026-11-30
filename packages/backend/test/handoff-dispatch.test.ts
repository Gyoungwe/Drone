import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { PermissionGate } from "../src/permissions/gate";
import type { SubagentDefinition } from "../src/tools/subagent/agents";
import { SubagentPanelService } from "../src/tools/subagent/panel";
import type { RunSubagentInput, SingleResult } from "../src/tools/subagent/runner";
import { makeSubagentTool } from "../src/tools/subagent/tool";

// T660 acceptance 1: both dispatch paths refuse a numbered bot without a full brief (stable code,
// names the missing fields) before any confirmation or model, and hand the brief to the runner.

const meta = (id: string) => ({
	id,
	state: "ready" as const,
	issues: [],
	approval: "builtin" as const,
	confirmedBefore: false,
	main: false,
	overridesBuiltin: false,
});
const ANALYSIS: SubagentDefinition = {
	name: "analysis",
	description: "",
	tools: ["read"],
	systemPrompt: "",
	source: "builtin",
	bot: meta("analysis"),
};
const SCOUT: SubagentDefinition = { ...ANALYSIS, name: "scout", bot: meta("scout") };
const LEGACY: SubagentDefinition = {
	...ANALYSIS,
	name: "old",
	source: "user",
	bot: { ...meta("legacy-0123456789abcdef"), idDerived: true },
};
const USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: { tokens: 0 } };
const BRIEF = { goal: "g", scope: "s", acceptance: "a", verification: "v", deliverables: "d" };

function panel() {
	const inputs: RunSubagentInput[] = [];
	const gate = new PermissionGate(() => undefined);
	const service = new SubagentPanelService({
		runner: {
			getModelRuntime: () => Promise.reject(new Error("unused")),
			getSubagentModel: async () => undefined,
			traces: {} as never,
		},
		resolveSession: () => ({
			session: {
				isStreaming: false,
				model: undefined,
				sendCustomMessage: async () => undefined,
				sessionManager: { appendCustomEntry: () => "entry" },
			} as never,
			cwd: "/proj",
			readOnly: false,
			projectTrusted: true,
			gate,
		}),
		emit: () => undefined,
		run: async (_deps, input): Promise<SingleResult> => {
			inputs.push(input);
			return { agent: input.agent.name, task: input.task, exitCode: 0, usage: USAGE, artifactPaths: {} };
		},
		discover: async () => [ANALYSIS, SCOUT, LEGACY],
		projectLimit: async () => 3,
		agentDir: "/home/u/.pi/agent",
	});
	return { service, inputs };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("panel dispatch", () => {
	it("refuses a numbered bot without a full brief and starts nothing", async () => {
		const { service, inputs } = panel();
		await expect(service.dispatch("parent", { tasks: [{ agent: "analysis", task: "x" }] })).rejects.toThrow(
			/^Task 1: handoff-brief-incomplete: "analysis" .*missing or blank: goal, scope, acceptance, verification, deliverables\.$/,
		);
		await expect(
			service.dispatch("parent", {
				tasks: [
					{ agent: "scout", task: "ok" },
					{ agent: "analysis", task: "x", brief: { ...BRIEF, verification: "  " } },
				],
			}),
		).rejects.toThrow(/^Task 2: handoff-brief-incomplete: .*missing or blank: verification\.$/);
		await flush();
		expect(inputs).toEqual([]);
	});

	it("hands the checked brief to the runner; scout and legacy definitions run without one", async () => {
		const { service, inputs } = panel();
		await service.dispatch("parent", {
			tasks: [
				{ agent: "analysis", task: "x", brief: { ...BRIEF, goal: " g " } },
				{ agent: "scout", task: "look" },
				{ agent: "old", task: "legacy" },
			],
		});
		await flush();
		await flush();
		expect(inputs.map((input) => [input.agent.name, input.brief])).toEqual([
			["analysis", BRIEF],
			["scout", undefined],
			["old", undefined],
		]);
		expect(inputs.every((input) => !("brief" in input) || input.agent.name === "analysis")).toBe(true);
	});
});

describe("subagent tool", () => {
	const ctx = {
		cwd: "/proj",
		hasUI: true,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "parent" },
		ui: { confirm: vi.fn(async () => true) },
	} as unknown as ExtensionContext;
	const tool = (gateConfirm = vi.fn(async () => true)) =>
		makeSubagentTool({
			getModelRuntime: () => Promise.reject(new Error("model must not start")),
			getSubagentModel: async () => undefined,
			gate: { confirm: gateConfirm } as never,
			traces: {} as never,
			discover: async () => [ANALYSIS, SCOUT, LEGACY],
		});

	it("refuses a numbered bot without a full brief before any confirmation or model", async () => {
		const confirm = vi.fn(async () => true);
		await expect(
			tool(confirm).execute("c", { agent: "analysis", task: "x" }, undefined, undefined, ctx),
		).rejects.toThrow(
			/^handoff-brief-incomplete: "analysis" .*missing or blank: goal, scope, acceptance, verification, deliverables\.$/,
		);
		await expect(
			tool(confirm).execute(
				"c",
				{
					tasks: [
						{ agent: "scout", task: "a" },
						{ agent: "analysis", task: "b", brief: { ...BRIEF, deliverables: "" } },
					],
				},
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow(/^handoff-brief-incomplete: .*missing or blank: deliverables\.$/);
		expect(confirm).not.toHaveBeenCalled();
	});

	it("does not ask scout or legacy definitions for a brief", async () => {
		// The brief check passes; the run then fails at the (stubbed) model runtime, as it would today.
		const result = await tool().execute("c", { agent: "scout", task: "x" }, undefined, undefined, ctx);
		expect(JSON.stringify(result.content)).toContain("model must not start");
		const legacy = await tool().execute("c", { agent: "old", task: "x" }, undefined, undefined, ctx);
		expect(JSON.stringify(legacy.content)).not.toContain("handoff-brief");
	});
});
