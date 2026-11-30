import { describe, expect, it } from "vitest";
import type { BotEntry } from "../src/bots/catalog";
import { mainBotLayers } from "../src/bots/main-bot";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";

const PLAYBOOKS = ["main-delegate", "main-catch-up", "main-deliver"];

function mainEntry(source: "builtin" | "user", approval: "builtin" | "confirmed"): BotEntry {
	return {
		name: "main",
		description: "",
		tools: [],
		systemPrompt: "ROLE",
		source,
		bot: {
			id: "main",
			state: "ready",
			issues: [],
			approval,
			confirmedBefore: false,
			main: true,
			overridesBuiltin: source !== "builtin",
			playbooks: PLAYBOOKS,
		},
	} as BotEntry;
}

const source = (entry: BotEntry) => ({
	mainBot: async () => entry,
	bundled: () => SHIPPED_BOTS,
	agentDir: () => "/agent",
});

describe("main bot playbooks", () => {
	it("a shipped main bot gets its three verified playbook files as skills", async () => {
		const layers = await mainBotLayers(source(mainEntry("builtin", "builtin")));
		expect(layers.skillPaths.map((path) => path.split("/").at(-2))).toEqual(PLAYBOOKS);
		expect(layers.appendSystemPrompt[0]).toContain("Playbook files (load with the read tool):");
	});

	it("a user's own main definition never points the main session at playbook files", async () => {
		const layers = await mainBotLayers(source(mainEntry("user", "confirmed")));
		expect(layers.skillPaths).toEqual([]);
		expect(layers.appendSystemPrompt).toEqual(["## Main bot role (main)\n\nROLE"]);
	});

	it("without a manifest nothing is listed, and without a main bot nothing at all", async () => {
		const noManifest = { ...source(mainEntry("builtin", "builtin")), bundled: () => undefined };
		expect((await mainBotLayers(noManifest)).skillPaths).toEqual([]);
		expect(await mainBotLayers(undefined)).toEqual({ appendSystemPrompt: [], skillPaths: [] });
	});
});
