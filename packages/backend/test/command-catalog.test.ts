import { describe, expect, it } from "vitest";
import {
	presentExtensionCommands,
	slashCommandsForLoader,
	slashCommandsForSession,
} from "../src/slash-commands";

const origin = { scope: "temporary", source: "fixture" };
const entry = (name: string, role?: string, sourceInfo = origin, invocationName = name) => ({
	name,
	invocationName,
	description: name,
	sourceInfo,
	...(role ? { droneMenu: { version: 1, canonical: "obsidian-setup", skill: "research-vault", role } } : {}),
});
const commands = () => [
	entry("obsidian-setup", "primary"),
	entry("setup", "alias"),
	entry("research-setup", "alias"),
	entry("other"),
];
describe("owned aliases are folded, not deleted or guessed", () => {
	it("presents one canonical setup and preserves both compatibility names as search metadata", () => {
		const list = presentExtensionCommands(commands() as never);
		expect(list.map((c) => c.name)).toEqual(["obsidian-setup", "other"]);
		expect(list[0]).toMatchObject({ ownerSkill: "research-vault", aliases: ["setup", "research-setup"] });
	});
	it("does not suppress a third-party setup or rewrite SDK collision suffixes", () => {
		const list = presentExtensionCommands([
			entry("obsidian-setup", "primary"),
			entry("setup", "alias", origin, "setup:1"),
			entry("setup", undefined, { scope: "user", source: "other" }, "setup:2"),
		] as never);
		expect(list.map((c) => c.name)).toEqual(["obsidian-setup", "setup:2"]);
		expect(list[0]?.aliases).toEqual(["setup:1"]);
	});
	it("keeps an orphan alias visible and does not mutate registered commands", () => {
		const raw = commands();
		const before = JSON.stringify(raw);
		presentExtensionCommands(raw as never);
		expect(JSON.stringify(raw)).toBe(before);
		expect(presentExtensionCommands([entry("setup", "alias")] as never)).toHaveLength(1);
	});
	it("does not infer ownership from a setup-like name or copied description", () => {
		const list = presentExtensionCommands([
			entry("obsidian-setup", "primary"),
			entry("setup", "alias", { scope: "user", source: "unrelated" }),
		] as never);
		expect(list.map((c) => c.name)).toEqual(["obsidian-setup", "setup"]);
	});
	it("draft and session catalogs use the same grouping and invocation names", () => {
		const rows = commands(),
			extension = { commands: new Map(rows.map((c) => [c.name, c])) };
		const loader = {
			getPrompts: () => ({ prompts: [] }),
			getSkills: () => ({ skills: [] }),
			getExtensions: () => ({ extensions: [extension] }),
		};
		const active = { resourceLoader: loader, extensionRunner: { getRegisteredCommands: () => rows } };
		expect(slashCommandsForSession(active as never)).toEqual(slashCommandsForLoader(loader as never));
	});
});
