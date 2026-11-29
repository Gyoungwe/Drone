import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { normalizeAlwaysWith } from "../src/capabilities/skill-frontmatter";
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

it("parses skill frontmatter alwaysWith declarations from installed skill files", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-command-catalog-skills-"));
	try {
		const fixtures = [
			{
				name: "synthetic-vault",
				frontmatter: "name: synthetic-vault\ndescription: Manage local vault\nalwaysWith:\n  - research\n",
				body: "Use /vault-setup to initialize.",
			},
			{
				name: "synthetic-workflow",
				frontmatter: "name: synthetic-workflow\ndescription: Research loop\nalwaysWith: research\n",
				body: "Use /workflow-setup to start.",
			},
		];
		for (const item of fixtures) {
			const dir = join(root, item.name);
			await mkdir(dir, { recursive: true });
			const path = join(dir, "SKILL.md");
			await writeFile(path, `---\n${item.frontmatter}---\n\n${item.body}\n`, "utf8");
			const text = await readFile(path, "utf8");
			const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
			expect(frontmatter).not.toBeNull();
			if (!frontmatter?.[1]) throw new Error(`Missing frontmatter: ${item.name}`);
			const metadata = parse(frontmatter[1]) as { name?: string; description?: string; alwaysWith?: unknown };
			expect(metadata.name).toBe(item.name);
			expect(typeof metadata.description).toBe("string");
			expect(normalizeAlwaysWith(metadata.alwaysWith).has("research")).toBe(true);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
