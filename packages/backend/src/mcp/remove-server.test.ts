import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atomicWriteFile } from "../atomic-write";
import {
	removeMcpServerFromSources,
	removeUserSkillDir,
	resolveRemovableUserSkillDir,
} from "./remove-server";

describe("removeMcpServerFromSources", () => {
	let rootDir = "";
	let agentDir = "";
	let projectDir = "";

	beforeEach(async () => {
		rootDir = await mkdtemp(join(tmpdir(), "drone-mcp-remove-"));
		agentDir = join(rootDir, "agent");
		projectDir = join(rootDir, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(projectDir, ".pi"), { recursive: true });
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
	});

	it("rejects prototype-pollution keys (__proto__, constructor, prototype)", async () => {
		const cfg = join(agentDir, "mcp.json");
		await writeFile(cfg, JSON.stringify({ mcpServers: { keep: { command: "npx keep" } } }), "utf8");
		const writeRaw = vi.fn(async (p: string, v: Record<string, unknown>) =>
			atomicWriteFile(p, `${JSON.stringify(v, null, 2)}\n`),
		);
		for (const key of ["__proto__", "constructor", "prototype"]) {
			await expect(
				removeMcpServerFromSources({ name: key, agentDir, cwd: projectDir, writeRaw }),
			).rejects.toThrow(/Invalid MCP server name/);
		}
		expect(writeRaw).not.toHaveBeenCalled();
	});

	it("removes only the target server while preserving sibling servers and unrelated top-level keys", async () => {
		const cfg = join(agentDir, "mcp.json");
		await writeFile(
			cfg,
			JSON.stringify({
				customMeta: "keep-me",
				mcpServers: {
					pubmed: { command: "npx pubmed" },
					fetch: { command: "npx fetch" },
				},
			}),
			"utf8",
		);
		const result = await removeMcpServerFromSources({
			name: "pubmed",
			agentDir,
			writeRaw: (p, v) => atomicWriteFile(p, `${JSON.stringify(v, null, 2)}\n`),
		});
		expect(result).toEqual({ projectScoped: false });
		const saved = JSON.parse(await readFile(cfg, "utf8")) as Record<string, unknown>;
		expect(saved.customMeta).toBe("keep-me");
		expect(saved.mcpServers).toEqual({ fetch: { command: "npx fetch" } });
	});
});

describe("resolveRemovableUserSkillDir & removeUserSkillDir", () => {
	let rootDir = "";
	let agentDir = "";
	let projectDir = "";
	let victimDir = "";

	beforeEach(async () => {
		rootDir = await mkdtemp(join(tmpdir(), "drone-skill-remove-"));
		agentDir = join(rootDir, "agent");
		projectDir = join(rootDir, "project");
		victimDir = join(rootDir, "victim");
		await mkdir(join(agentDir, "skills", "good-skill"), { recursive: true });
		await writeFile(join(agentDir, "skills", "good-skill", "SKILL.md"), "# good", "utf8");
		await mkdir(join(projectDir, ".pi", "skills", "proj-skill"), { recursive: true });
		await writeFile(join(projectDir, ".pi", "skills", "proj-skill", "SKILL.md"), "# proj", "utf8");
		await mkdir(join(projectDir, "src", "other"), { recursive: true });
		await writeFile(join(projectDir, "src", "other", "SKILL.md"), "# arbitrary", "utf8");
		await mkdir(victimDir, { recursive: true });
		await writeFile(join(victimDir, "SKILL.md"), "# victim", "utf8");
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
	});

	it("allows removing direct child user and project skill directories", async () => {
		const trashed: string[] = [];
		const userSkill = join(agentDir, "skills", "good-skill", "SKILL.md");
		await removeUserSkillDir(userSkill, agentDir, projectDir, async (p) => {
			trashed.push(p);
		});
		expect(trashed).toHaveLength(1);
		expect(trashed[0]?.endsWith(join("skills", "good-skill"))).toBe(true);

		const projSkill = join(projectDir, ".pi", "skills", "proj-skill", "SKILL.md");
		const resolvedProj = await resolveRemovableUserSkillDir(projSkill, agentDir, projectDir);
		expect(resolvedProj.endsWith(join(".pi", "skills", "proj-skill"))).toBe(true);
	});

	it("rejects symlink escapes (both external targets and sibling skill targets)", async () => {
		const outsideLink = join(agentDir, "skills", "escape-link");
		await symlink(victimDir, outsideLink);
		await expect(
			resolveRemovableUserSkillDir(join(outsideLink, "SKILL.md"), agentDir, projectDir),
		).rejects.toThrow(/Symlinked skill directories/);

		const siblingLink = join(agentDir, "skills", "sibling-link");
		await symlink(join(agentDir, "skills", "good-skill"), siblingLink);
		await expect(
			resolveRemovableUserSkillDir(join(siblingLink, "SKILL.md"), agentDir, projectDir),
		).rejects.toThrow(/Symlinked skill directories/);
		expect(existsSync(join(agentDir, "skills", "good-skill", "SKILL.md"))).toBe(true);
	});

	it("rejects traversal, skills root, nested subdirs, arbitrary project dirs, relative paths, and NUL bytes", async () => {
		const cases = [
			join(agentDir, "skills", "good-skill", "..", "..", "victim", "SKILL.md"),
			join(agentDir, "skills"),
			join(agentDir, "skills", "SKILL.md"),
			join(projectDir, "src", "other", "SKILL.md"),
			join(victimDir, "SKILL.md"),
			"skills/good-skill/SKILL.md",
			`${join(agentDir, "skills", "good-skill", "SKILL.md")}\0`,
			join(agentDir, "skills", "good-skill", "nonexistent.md"),
		];
		for (const bad of cases) {
			await expect(resolveRemovableUserSkillDir(bad, agentDir, projectDir)).rejects.toThrow();
		}
	});
});
