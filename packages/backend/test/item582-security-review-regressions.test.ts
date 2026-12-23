import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	addMcpServerStructured,
	updateMcpServerStructured,
	validateHttpsUrl,
} from "../src/nsh-host/handlers/acp-detect";
import { installCatalogConnector } from "../src/nsh-host/handlers/connectors-catalog";
import { createMcpActionHandlers } from "../src/nsh-host/handlers/settings-mcp-actions";
import { DRONE_SOURCE_LOCK_FILENAME } from "../src/nsh-host/handlers/skills-security";
import { createNshRouter } from "../src/nsh-host/router";
import type { NshHostContext } from "../src/nsh-host/types";
import { isReadOnlyCalendarBot } from "../src/services/session-calendar";
import { mcpSettings } from "../src/session-engine/mcp-settings";
import { createCalendarTool } from "../src/tools/calendar-tool";

const tempDirs: string[] = [];
async function makeTemp(prefix = "i582-review-"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}
afterEach(async () => {
	while (tempDirs.length > 0) await rm(tempDirs.pop() as string, { recursive: true, force: true });
});

async function seedSkillWithLock(rootDir: string, slug: string, sourceRepo: string, sourceUrl: string) {
	const dir = join(rootDir, slug);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "SKILL.md"), `---\nname: ${slug}\n---\n# ${slug}\n`);
	const now = "2026-12-23T00:00:00.000Z";
	await writeFile(
		join(dir, DRONE_SOURCE_LOCK_FILENAME),
		JSON.stringify({
			version: 1,
			schemaVersion: 1,
			sourceRepo,
			sourceUrl,
			slug,
			installedAt: now,
			importedAt: now,
			scannedAt: now,
			hasScripts: false,
			requiresScriptApproval: true,
			files: [],
		}),
	);
}

it("skills-remove: fails closed when projectTrust is absent for unscoped or project removal", async () => {
	const root = await makeTemp();
	const [agentDir, proj] = [join(root, "agent"), join(root, "proj")];
	const projSkills = join(proj, ".pi", "skills");
	await Promise.all([
		mkdir(join(agentDir, "skills"), { recursive: true }),
		mkdir(projSkills, { recursive: true }),
	]);
	await seedSkillWithLock(
		projSkills,
		"proj-only",
		"acme/bio",
		"https://github.com/acme/bio/tree/main/skills/proj-only",
	);
	const router = createNshRouter({
		backend: {},
		agentDir,
		defaultCwd: proj,
		workspaceRoots: new Set([proj]),
		emitEvent: () => undefined,
	});
	await expect(router.invoke("settings.removeSkill", [{ id: "proj-only" }])).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
	await expect(
		router.invoke("settings.removeSkill", [{ id: "proj-only", scope: "project", projectCwd: proj }]),
	).rejects.toMatchObject({ code: "UNTRUSTED_PROJECT" });
	await expect(
		router.invoke("settings.removeSkill", [{ id: "proj-only", projectCwd: proj }]),
	).rejects.toMatchObject({ code: "UNTRUSTED_PROJECT" });
	expect(existsSync(join(projSkills, "proj-only"))).toBe(true);
});

it("skills-remove: blocks unscoped removeSkill and removeSkillRepo outside workspaceRoots", async () => {
	const root = await makeTemp();
	const [agentDir, proj, outside] = [join(root, "agent"), join(root, "proj"), join(root, "outside")];
	const outsideSkills = join(outside, ".pi", "skills");
	await Promise.all([
		mkdir(join(agentDir, "skills"), { recursive: true }),
		mkdir(proj, { recursive: true }),
		mkdir(outsideSkills, { recursive: true }),
	]);
	await seedSkillWithLock(
		outsideSkills,
		"victim",
		"acme/bio",
		"https://github.com/acme/bio/tree/main/skills/victim",
	);
	const ctx: NshHostContext = {
		backend: { projectTrust: { read: () => ({ trusted: true, fingerprint: "fp" }) } as never },
		agentDir,
		defaultCwd: proj,
		workspaceRoots: new Set([proj]),
		emitEvent: () => undefined,
	};
	const router = createNshRouter(ctx);
	await expect(
		router.invoke("settings.removeSkill", [{ id: "victim", projectCwd: outside }]),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	await expect(
		router.invoke("settings.removeSkillRepo", [{ repoId: "acme/bio", projectCwd: outside }]),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	expect(existsSync(join(outsideSkills, "victim"))).toBe(true);
});

it("skills-remove: requires sourceUrl prefix agreement when removeSkillRepo specifies sourceUrl", async () => {
	const root = await makeTemp();
	const agentDir = join(root, "agent");
	const gSkills = join(agentDir, "skills");
	await mkdir(gSkills, { recursive: true });
	await seedSkillWithLock(
		gSkills,
		"gh-skill",
		"acme/bio",
		"https://github.com/acme/bio/tree/main/skills/gh-skill",
	);
	const router = createNshRouter({
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	});
	await expect(
		router.invoke("settings.removeSkillRepo", [
			{ repoId: "acme/bio", sourceUrl: "https://gitlab.example.com/acme/bio", scope: "global" },
		]),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(existsSync(join(gSkills, "gh-skill"))).toBe(true);
	const removed = await router.invoke("settings.removeSkillRepo", [
		{ repoId: "acme/bio", sourceUrl: "https://github.com/acme/bio", scope: "global" },
	]);
	expect(removed).toMatchObject({ ok: true, removedCount: 1, removedSkillIds: ["gh-skill"] });
});

it("mcp-crud: never copies global plaintext headers into .pi/mcp.json on project override", async () => {
	const root = await makeTemp();
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(join(cwd, ".pi"), { recursive: true })]);
	await addMcpServerStructured(agentDir, {
		name: "github",
		transport: "https",
		url: "https://api.github.example.com/mcp",
		headers: { Authorization: "Bearer super-secret-global-token-xyz" },
	});
	await updateMcpServerStructured(
		agentDir,
		"github",
		{ enabled: false, scope: "project" },
		{ scope: "project", cwd, projectTrusted: true },
	);
	const projRaw = await readFile(join(cwd, ".pi", "mcp.json"), "utf8");
	expect(projRaw).not.toContain("super-secret-global-token-xyz");
	expect(JSON.parse(projRaw).mcpServers.github).toEqual({ enabled: false });
});

it("mcp-crud & mcp-settings: blocks cross-scope cloning on update and explicit global remove", async () => {
	const root = await makeTemp();
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(join(cwd, ".pi"), { recursive: true })]);
	await addMcpServerStructured(
		agentDir,
		{ name: "proj-only", transport: "https", url: "https://proj.example.com/mcp" },
		{ scope: "project", cwd, projectTrusted: true },
	);
	await expect(
		updateMcpServerStructured(
			agentDir,
			"proj-only",
			{ enabled: false },
			{ scope: "global", cwd, projectTrusted: true },
		),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);

	const api = mcpSettings(agentDir, { cwd, projectTrusted: true });
	expect(() => api.remove("proj-only", { scope: "global" })).toThrow(/Project MCP servers/);
	expect(
		JSON.parse(await readFile(join(cwd, ".pi", "mcp.json"), "utf8")).mcpServers["proj-only"],
	).toBeDefined();
});

it("mcp-validation: rejects conflicting url+command and obfuscated loopback encodings", async () => {
	const root = await makeTemp();
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	await expect(
		addMcpServerStructured(agentDir, {
			name: "both",
			url: "https://mcp.example.com/mcp",
			command: "node",
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });

	for (const obfuscated of [
		"http://2130706433/mcp",
		"http://0x7f000001/mcp",
		"http://0177.0.0.1/mcp",
		"http://127.1/mcp",
		"http://localhost./mcp",
		"http://[0:0:0:0:0:0:0:1]/mcp",
		"http://[::ffff:127.0.0.1]/mcp",
	]) {
		expect(() => validateHttpsUrl(obfuscated, { allowLoopback: true })).toThrow();
	}
});

it("mcp-crud: allows loopback HTTP in manual add/update while blocking non-loopback and catalog loopback", async () => {
	const root = await makeTemp();
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });

	const added = await addMcpServerStructured(agentDir, {
		name: "local-ip",
		transport: "https",
		url: "http://127.0.0.1:8787/mcp",
	});
	expect(added.url).toBe("http://127.0.0.1:8787/mcp");

	const updated = await updateMcpServerStructured(agentDir, "local-ip", {
		transport: "streamable-http",
		url: "http://localhost:3000/mcp",
	});
	expect(updated.url).toBe("http://localhost:3000/mcp");

	for (const blocked of [
		"http://169.254.169.254/latest",
		"http://10.0.0.1/mcp",
		"http://0x7f000001/mcp",
		"http://example.com/mcp",
	]) {
		await expect(
			addMcpServerStructured(agentDir, { name: "bad-add", transport: "https", url: blocked }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(updateMcpServerStructured(agentDir, "local-ip", { url: blocked })).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}

	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	await expect(
		installCatalogConnector(ctx, {
			id: "ext-loopback",
			name: "ext-loopback",
			transport: "streamable-http",
			url: "http://127.0.0.1:8787/mcp",
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	expect(() => validateHttpsUrl("http://127.0.0.1:8787/mcp")).toThrow();
});

it("settings-mcp-actions: canonicalizes project cwd before triggering reload in refreshMcpServer", async () => {
	const root = await makeTemp();
	const realRoot = realpathSync.native(root);
	const reload = vi.fn(async () => ({ reloaded: 1, deferred: 0, failed: [] }));
	const handlers = createMcpActionHandlers({
		list: () =>
			[{ name: "proj-mcp", scope: "project", source: "", config: { url: "https://a.test/mcp" } }] as never,
		tools: async () => [{ name: "ping", exposure: "deferred" }],
		resolveCwd: () => realRoot,
		reload,
	});
	const res = await handlers["settings.refreshMcpServer"]?.({ name: "proj-mcp", cwd: `${root}/.` });
	expect(res).toMatchObject({ ok: true, reload: { reloaded: 1, deferred: 0, failed: [] } });
	expect(reload).toHaveBeenCalledWith(realRoot);
});

it("calendar: classifies reviewer variants as read-only and blocks ctx.__droneTaintContext writes", async () => {
	expect(isReadOnlyCalendarBot("reviewer", undefined, ["read", "write"])).toBe(true);
	expect(isReadOnlyCalendarBot("code-reviewer", undefined, ["read", "write", "bash"])).toBe(true);
	expect(isReadOnlyCalendarBot("blind-reviewer", undefined, ["read", "write"])).toBe(true);
	expect(isReadOnlyCalendarBot("worker", "Code Reviewer", ["read", "write"])).toBe(true);

	const root = await makeTemp();
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	const tool = createCalendarTool({ agentDir });
	const taintedCtx = {
		cwd: root,
		sessionManager: { getSessionId: () => "main-1" },
		__droneTaintContext: { tainted: true, taintSources: ["external.pdf"] },
	} as never;
	await expect(
		tool.execute(
			"t1",
			{ action: "create", kind: "reminder", title: "Blocked", dueAt: 1000 },
			undefined,
			undefined,
			taintedCtx,
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const listed = await tool.execute("t2", { action: "list" }, undefined, undefined, taintedCtx);
	expect((listed.details as { count: number }).count).toBe(0);
});
