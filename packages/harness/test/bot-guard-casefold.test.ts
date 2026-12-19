import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { guardBotDefinitions } from "../src/permissions/bot-guard.ts";

const createdDirs: string[] = [];

afterEach(() => {
	for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDirs() {
	const root = mkdtempSync(join(tmpdir(), "bot-guard-fold-"));
	createdDirs.push(root);
	const agentDir = join(root, "café-agent");
	const project = join(root, "project");
	mkdirSync(join(agentDir, "memory"), { recursive: true });
	mkdirSync(project, { recursive: true });
	return { agentDir, project };
}

const write = (path: string, agentDir: string, base: string) =>
	guardBotDefinitions("write", { path, content: "x" }, agentDir, base);

it("blocks memory writes spelled with other case or Unicode normalization", async () => {
	const { agentDir, project } = makeDirs();
	const nfdAgentDir = agentDir.normalize("NFD");
	for (const path of [
		join(agentDir, "Memory", "Global", "fact.md"),
		join(nfdAgentDir, "memory", "fact.md"),
		join(agentDir, "PI-CORE", "Memory", "fact.md"),
		join(project, ".PI", "MEMORY", "fact.md"),
	])
		expect(await write(path, agentDir, project)).toMatchObject({ block: true });
});

it("does not block ordinary files whose names only resemble memory roots", async () => {
	const { agentDir, project } = makeDirs();
	for (const path of [
		join(project, "Projects", "normal.md"),
		join(project, "memory", "notes.md"),
		join(agentDir, "memory-archive", "fact.md"),
	])
		expect(await write(path, agentDir, project)).toBeUndefined();
});
