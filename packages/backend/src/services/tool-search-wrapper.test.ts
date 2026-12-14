import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
	createDroneToolSearchExtension,
	DRONE_TOOL_SEARCH_DEFAULT_LIMIT,
	DRONE_TOOL_SEARCH_MAX_LIMIT,
} from "./tool-search-wrapper";

function setupHarness(
	tools: Array<{ name: string; description: string; exposure: "direct" | "deferred" | "codemode" }>,
	initialActive: string[],
) {
	let active = [...initialActive];
	let registered: ToolDefinition | undefined;
	const pi = {
		getActiveTools: () => [...active],
		setActiveTools: (next: string[]) => {
			active = [...next];
		},
		getAllTools: () =>
			tools.map((t) => ({
				name: t.name,
				description: t.description,
				exposure: t.exposure,
				parameters: Type.Object({}),
				sourceInfo: {
					path: "<test>",
					source: "test",
					scope: "user" as const,
					origin: "top-level" as const,
				},
			})),
		registerTool: (def: ToolDefinition) => {
			registered = def;
		},
	} as unknown as ExtensionAPI;

	const ext = createDroneToolSearchExtension();
	if (typeof ext === "function") ext(pi);
	else ext.factory(pi);
	if (!registered) throw new Error("tool_search was not registered");
	return {
		tool: registered,
		getActive: () => active,
	};
}

describe("createDroneToolSearchExtension", () => {
	const deferredTools = Array.from({ length: 8 }, (_, idx) => ({
		name: `bio_analysis_tool_${idx + 1}`,
		description: `Bioinformatics analysis helper ${idx + 1} for genomics data`,
		exposure: "deferred" as const,
	}));

	it("prepends already-available direct/active tools when searching for subagent", async () => {
		const { tool } = setupHarness(
			[
				{ name: "subagent", description: "Dispatch child specialist bots", exposure: "direct" },
				{ name: "bot_roster", description: "List available bots", exposure: "direct" },
				{ name: "knowledge_search", description: "Search vault knowledge", exposure: "direct" },
				...deferredTools,
			],
			["tool_search", "subagent", "bot_roster", "knowledge_search"],
		);

		const result = await tool.execute(
			"call-1",
			{ query: "subagent delegate knowledge bot" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text.split("\n")[0]).toContain("Already available (direct/active, no load needed):");
		expect(text.split("\n")[0]).toContain("subagent");
		expect((result.details as { alreadyAvailable?: string[] }).alreadyAvailable).toContain("subagent");
	});

	it("defaults limit to 3 and clamps explicit limit to 5", async () => {
		const { tool, getActive } = setupHarness(deferredTools, ["tool_search"]);
		const res1 = await tool.execute(
			"call-2",
			{ query: "bioinformatics analysis genomics" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		const loaded1 = (res1.details as { loaded: string[] }).loaded;
		expect(loaded1.length).toBeLessThanOrEqual(DRONE_TOOL_SEARCH_DEFAULT_LIMIT);
		expect(getActive().length).toBe(1 + loaded1.length);

		const { tool: tool2 } = setupHarness(deferredTools, ["tool_search"]);
		const res2 = await tool2.execute(
			"call-3",
			{ query: "bioinformatics analysis genomics", limit: 20 } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		const loaded2 = (res2.details as { loaded: string[] }).loaded;
		expect(loaded2.length).toBeLessThanOrEqual(DRONE_TOOL_SEARCH_MAX_LIMIT);
	});

	it("loads only the single exact deferred tool on exact name query", async () => {
		const { tool, getActive } = setupHarness(
			[
				{
					name: "evidence_freeze_plan",
					description: "Freeze analysis plan with SHA-256",
					exposure: "deferred",
				},
				{ name: "evidence_capture", description: "Capture evidence manifest", exposure: "deferred" },
				...deferredTools,
			],
			["tool_search"],
		);

		const res = await tool.execute(
			"call-4",
			{ query: "evidence_freeze_plan" } as never,
			undefined as never,
			undefined,
			{} as never,
		);
		expect((res.details as { loaded: string[] }).loaded).toEqual(["evidence_freeze_plan"]);
		expect(getActive()).toEqual(["tool_search", "evidence_freeze_plan"]);
	});
});
