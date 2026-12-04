import { RESEARCH_SKILL_SOURCES, type SlashCommandInfo, WORKFLOW_PROFILES } from "@drone/shared";
import { describe, expect, it } from "vitest";
import {
	extractSlashToken,
	filterCommands,
	groupCommands,
	menuCommands,
	removeSlashToken,
} from "./slash-filter";

const blocked = new Set(
	RESEARCH_SKILL_SOURCES.flatMap((s) => s.skills.filter((k) => !k.bundled).map((k) => k.name)),
);
const commands: SlashCommandInfo[] = [
	{ name: "compact", source: "builtin", description: "", supported: true },
	...WORKFLOW_PROFILES.filter((p) => !blocked.has(p.name)).map((p) => ({
		name: `skill:${p.name}`,
		source: "skill" as const,
		description: p.name,
		supported: true,
	})),
	...["ars-full", "ars-reviewer"].map((name) => ({
		name,
		source: "template" as const,
		description: "",
		supported: true,
	})),
	{ name: "skill:user-local-tool", source: "skill", description: "Local user skill", supported: true },
	{ name: "help", source: "extension", description: "Show help", supported: true },
];

describe("slash command menu without six-direction workflow navigation", () => {
	it("omits workflow:<direction> navigation rows while preserving builtin and user skill commands", () => {
		const list = menuCommands(commands, "");
		expect(list.some((c) => c.name.startsWith("workflow:"))).toBe(false);
		expect(list.some((c) => c.name === "compact")).toBe(true);
		expect(list.some((c) => c.name === "skill:user-local-tool")).toBe(true);
		expect(list.some((c) => c.name === "help")).toBe(true);
		expect(list.some((c) => c.name === "skill:nature-writing")).toBe(false);
		expect(list.some((c) => c.name === "ars-full")).toBe(false);
	});

	it("never emits a workflow group in grouped menu output", () => {
		const groups = groupCommands(commands, "");
		expect(groups.map((g) => g.source)).not.toContain("workflow");
		expect(groups.some((g) => g.source === "builtin")).toBe(true);
		expect(groups.some((g) => g.source === "skill")).toBe(true);
		expect(groups.some((g) => g.source === "extension")).toBe(true);
	});

	it("advanced browsing and /skill: searches retain every original command", () => {
		expect(menuCommands(commands, "", true)).toHaveLength(commands.length);
		for (const command of commands) {
			expect(menuCommands(commands, command.name).some((c) => c.name === command.name)).toBe(true);
		}
		expect(menuCommands(commands, "nature-shared").some((c) => c.name === "skill:nature-shared")).toBe(true);
		expect(menuCommands(commands, "skill:user").some((c) => c.name === "skill:user-local-tool")).toBe(true);
		expect(filterCommands(commands, "local").some((c) => c.name === "skill:user-local-tool")).toBe(true);
	});

	it("rendered, Enter and Tab lists share the exact ordering for every view", () => {
		for (const advanced of [false, true]) {
			for (const query of ["", "paper", "skill:anndata", "comp", "help"]) {
				expect(menuCommands(commands, query, advanced)).toEqual(
					groupCommands(commands, query, advanced).flatMap((g) => g.items),
				);
			}
		}
	});

	it("returns empty for an empty SDK catalog", () => {
		expect(menuCommands([], "")).toEqual([]);
		expect(groupCommands([], "")).toEqual([]);
	});

	it("matches builtin commands by prefix and skills by bare name or description", () => {
		expect(menuCommands(commands, "comp").map((c) => c.name)).toEqual(["compact"]);
		expect(menuCommands(commands, "user-local").map((c) => c.name)).toEqual(["skill:user-local-tool"]);
		expect(menuCommands(commands, "Local user").map((c) => c.name)).toEqual(["skill:user-local-tool"]);
	});

	it("keeps specialized templates hidden in default mode until toggled or queried", () => {
		const defaultNames = menuCommands(commands, "", false).map((c) => c.name);
		expect(defaultNames).not.toContain("ars-full");
		expect(defaultNames).not.toContain("ars-reviewer");
		const advancedNames = menuCommands(commands, "", true).map((c) => c.name);
		expect(advancedNames).toContain("ars-full");
		expect(advancedNames).toContain("ars-reviewer");
		expect(menuCommands(commands, "ars-full").map((c) => c.name)).toEqual(["ars-full"]);
	});

	it("ignores unsupported workflow direction queries cleanly without inventing synthetic rows", () => {
		for (const direction of ["planning", "evidence", "analysis", "writing", "presentation", "engineering"]) {
			expect(menuCommands(commands, `workflow:${direction}`)).toEqual([]);
		}
		expect(menuCommands(commands, "workflow:")).toEqual([]);
	});

	it("preserves slash token extraction and removal for normal commands and /skill: completion", () => {
		const token = extractSlashToken("/skill:user", 11);
		expect(token).toEqual({ start: 0, end: 11, query: "skill:user" });
		if (token) expect(removeSlashToken("/skill:user hello", token)).toBe("hello");
		const mid = extractSlashToken("run /comp", 9);
		expect(mid).toEqual({ start: 4, end: 9, query: "comp" });
		if (mid) expect(removeSlashToken("run /comp now", mid)).toBe("run now");
	});

	it("matches command aliases and case-insensitive /skill: queries without workflow fallback", () => {
		const aliased: SlashCommandInfo[] = [
			...commands,
			{ name: "clear-history", aliases: ["reset"], source: "builtin", description: "", supported: true },
		];
		expect(menuCommands(aliased, "reset").map((c) => c.name)).toEqual(["clear-history"]);
		expect(menuCommands(aliased, "SKILL:USER").map((c) => c.name)).toEqual(["skill:user-local-tool"]);
		expect(menuCommands(aliased, "USER-LOCAL").map((c) => c.name)).toEqual(["skill:user-local-tool"]);
		expect(groupCommands(aliased, "reset").map((g) => g.source)).toEqual(["builtin"]);
	});
});
