import { describe, expect, it, vi } from "vitest";
import { applyMainBotInitialTools, MAIN_CORE_HARNESS_TOOLS } from "./session-codemode-and-tools";

function makeFakeSession(allToolNames: string[]) {
	let active = [...allToolNames];
	const setActiveToolsByName = vi.fn((names: string[]) => {
		active = [...names];
	});
	return {
		session: {
			getAllTools: () =>
				allToolNames.map((name) => ({
					name,
					description: name,
					parameters: {},
					exposure: "direct" as const,
					sourceInfo: {
						path: "<builtin>",
						source: "builtin",
						scope: "user" as const,
						origin: "top-level" as const,
						baseDir: "",
					},
				})),
			getActiveToolNames: () => active,
			setActiveToolsByName,
		},
		getActive: () => active,
		setActiveToolsByName,
	};
}

function makeFakeBots(tools: string[]) {
	return {
		readRoster: vi.fn(async () => [{ id: "main", tools }]),
	};
}

describe("applyMainBotInitialTools", () => {
	it("preserves core harness routing tools even when an outdated user main.md omits them", async () => {
		const { session, getActive } = makeFakeSession([
			"read",
			"bash",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"capability_load",
			"tool_search",
			"codemode",
			"subagent",
			"bot_roster",
			"ask_user",
			"deliver_files",
			"todo",
			"memory_save",
			"analysis_run",
		]);
		// Outdated user-level main.md missing capability_load / tool_search / codemode / bot_roster.
		const bots = makeFakeBots(["read", "bash", "edit", "write", "subagent", "ask_user", "deliver_files"]);

		await applyMainBotInitialTools(session, "/tmp/research-project", bots, true);

		expect(getActive()).toEqual(
			expect.arrayContaining(["read", "bash", "edit", "write", ...MAIN_CORE_HARNESS_TOOLS]),
		);
		expect(getActive()).toContain("capability_load");
		expect(getActive()).toContain("tool_search");
		expect(getActive()).toContain("codemode");
		// Specialist tools not declared by main.md remain excluded.
		expect(getActive()).not.toContain("analysis_run");
	});

	it("leaves active tools untouched when main.md declares wildcard '*'", async () => {
		const { session, setActiveToolsByName } = makeFakeSession(["read", "capability_load", "analysis_run"]);
		const bots = makeFakeBots(["*"]);

		await applyMainBotInitialTools(session, "/tmp/research-project", bots, true);

		expect(setActiveToolsByName).not.toHaveBeenCalled();
	});

	it("deduplicates mixed-case duplicates and never introduces unregistered tool names", async () => {
		const { session, getActive } = makeFakeSession([
			"read",
			"bash",
			"capability_load",
			"tool_search",
			"subagent",
			"analysis_run",
		]);
		const bots = makeFakeBots([
			"READ",
			"read",
			"Bash",
			"SUBAGENT",
			"subagent",
			"nonexistent_ghost_tool",
			"codemode",
		]);

		await applyMainBotInitialTools(session, "/tmp/research-project", bots, true);

		const active = getActive();
		expect(active).toEqual(["read", "bash", "capability_load", "tool_search", "subagent"]);
		expect(new Set(active).size).toBe(active.length);
		expect(active).not.toContain("nonexistent_ghost_tool");
		expect(active).not.toContain("codemode");
		expect(active).not.toContain("analysis_run");
	});
});
