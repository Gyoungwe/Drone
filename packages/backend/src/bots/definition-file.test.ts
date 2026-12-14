import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { parseFrontmatter } from "../session-engine/sdk";
import { serializeDefinition, writeDefinitionFile } from "./definition-file";

it("serializes bot definitions that round-trip cleanly through Pi 1.9 parseFrontmatter", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bot-def-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const target = join(dir, "assistant.md");
	const content = serializeDefinition({
		id: "lit-helper",
		name: "Literature Helper",
		description: 'Reads "papers" & summarizes: key findings',
		tools: ["read", "grep"],
		model: "claude-sonnet",
		mcpServers: ["zotero"],
		memory: "project",
		enabled: false,
		permission: "full",
		skills: [],
		prompt: "You are a concise literature assistant.\n",
	});
	await writeDefinitionFile(target, content);
	const saved = await readFile(target, "utf8");
	const parsed = parseFrontmatter<Record<string, unknown>>(saved);
	expect(parsed.frontmatter).toMatchObject({
		id: "lit-helper",
		name: "Literature Helper",
		description: 'Reads "papers" & summarizes: key findings',
		tools: ["read", "grep"],
		model: "claude-sonnet",
		mcpServers: ["zotero"],
		memory: "project",
		enabled: false,
		permission: "full",
		skills: [],
	});
	expect(parsed.body.trim()).toBe("You are a concise literature assistant.");
});

it("rejects malformed YAML frontmatter before writing to disk", async () => {
	const dir = await mkdtemp(join(tmpdir(), "bot-def-bad-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const target = join(dir, "bad.md");
	await expect(writeDefinitionFile(target, "---\n: : [invalid\n---\nBody\n")).rejects.toThrow();
});
