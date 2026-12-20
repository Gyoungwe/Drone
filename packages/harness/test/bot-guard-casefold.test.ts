import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { guardBotDefinitions } from "../src/permissions/bot-guard.ts";

/** `forced` stands in for the volume's real case behaviour; undefined = probe the real filesystem. */
const volume = vi.hoisted(() => ({ forced: undefined as boolean | undefined }));
vi.mock("@gyoungwe/drone-contracts/permissions", async (importOriginal) => {
	const real = await importOriginal<typeof import("@gyoungwe/drone-contracts/permissions")>();
	return {
		...real,
		caseFolder: (path: string) => real.caseFolder(path, (p) => volume.forced ?? real.pathFoldsCase(p)),
	};
});

const createdDirs: string[] = [];

afterEach(() => {
	volume.forced = undefined;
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
	volume.forced = true; // case-insensitive volume (APFS/NTFS, or one mounted into a Linux container)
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

it("follows the real volume: mixed-case memory writes are blocked exactly when the volume folds case", async () => {
	const { agentDir, project } = makeDirs();
	const folds = existsSync(join(agentDir, "MEMORY"));
	const verdict = await write(join(agentDir, "Memory", "fact.md"), agentDir, project);
	expect(verdict?.block).toBe(folds ? true : undefined);
	expect(await write(join(agentDir, "memory", "fact.md"), agentDir, project)).toMatchObject({ block: true });
});

it("does not treat another-cased folder as the memory root on case-sensitive volumes (#548)", async () => {
	volume.forced = false;
	const agentDir = "/var/lib/drone";
	expect(await write("/var/lib/Drone/memory/report.md", agentDir, "/srv/project")).toBeUndefined();
	expect(await write("/var/lib/drone/memory/report.md", agentDir, "/srv/project")).toMatchObject({
		block: true,
	});
	expect(await write("/srv/project/.PI/Memory/fact.md", agentDir, "/srv/project")).toMatchObject({
		block: true,
	});
});
