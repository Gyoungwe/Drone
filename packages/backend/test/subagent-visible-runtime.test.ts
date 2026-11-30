import { describe, expect, it } from "vitest";
import { CapabilityResourceLoader, SkillVisibility } from "../src/capabilities/resource-loader";
import { CapabilityRuntime } from "../src/capabilities/runtime";

// T651：智能体模式退役后，subagent 不再被任何模式白名单隐藏。
function loader() {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: { flagValues: new Map() } }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => undefined,
		reload: async () => undefined,
	} as never;
}

function session(resourceLoader: unknown) {
	const tools = ["read", "bash", "ask_user", "todo", "subagent"].map((name) => ({
		name,
		description: name,
		parameters: { type: "object", properties: {} },
	}));
	let active: string[] = [];
	return {
		resourceLoader,
		getAllTools: () => tools,
		getActiveToolNames: () => [...active],
		setActiveToolsByName: (names: string[]) => {
			active = names.filter((n) => tools.some((t) => t.name === n));
		},
	} as never;
}

describe("subagent tool visibility without agent modes", () => {
	it("keeps subagent in the active tool set after bind and later re-applies", () => {
		const visibility = new SkillVisibility();
		const runtime = new CapabilityRuntime(visibility);
		runtime.bind(session(new CapabilityResourceLoader(loader(), visibility)), {
			extraAlwaysOn: ["subagent", "read", "bash"],
		});
		expect(runtime.state().activeTools).toContain("subagent");
		runtime.setContextWindow(8_000);
		expect(runtime.state().activeTools).toContain("subagent");
	});
});
