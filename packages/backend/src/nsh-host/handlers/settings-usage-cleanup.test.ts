import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import { createSettingsHandlers } from "./settings";
import { usageSettings, usageStatsPath } from "./settings-usage";

function makeCtx(agentDir: string, overrides: Partial<NshHostContext> = {}): NshHostContext {
	return {
		agentDir,
		backend: {},
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		emitEvent: () => undefined,
		...overrides,
	};
}

async function seedCleanupFixture(agentDir: string) {
	const mcpFile = join(agentDir, "mcp.json");
	await writeFile(
		mcpFile,
		JSON.stringify({
			mcpServers: {
				zeroMcp: { command: "node", exposure: "deferred" },
				staleMcp: { command: "node", exposure: "deferred" },
				activeMcp: { command: "node", exposure: "deferred" },
			},
		}),
	);
	for (const slug of ["zero-skill", "stale-skill", "active-skill", "builtin-skill"]) {
		await mkdir(join(agentDir, "skills", slug), { recursive: true });
		await writeFile(join(agentDir, "skills", slug, "SKILL.md"), `---\nname: ${slug}\n---\nBody\n`);
	}
	const staleDate = new Date(Date.now() - 45 * 86_400_000).toISOString();
	const recentDate = new Date(Date.now() - 2 * 86_400_000).toISOString();
	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(
		usageStatsPath(agentDir),
		JSON.stringify({
			version: 1,
			updatedAt: recentDate,
			skills: {
				"stale-skill": { count: 4, lastUsedAt: staleDate },
				"active-skill": { count: 9, lastUsedAt: recentDate },
			},
			mcp: {
				staleMcp: { count: 2, lastUsedAt: staleDate },
				activeMcp: { count: 5, lastUsedAt: recentDate },
			},
			connectors: {},
			commands: {},
		}),
	);
	return mcpFile;
}

it("hydrates MCP usageCount and lastUsedAt in settings.listIntegrations from mcp and connectors buckets", async ({
	onTestFinished,
}) => {
	const agentDir = await mkdtemp(join(tmpdir(), "idle-hydrate-"));
	onTestFinished(() => rm(agentDir, { recursive: true, force: true }));
	await writeFile(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				biomcp: { url: "https://biomcp.example.org/mcp", exposure: "deferred" },
				unused: { command: "node", exposure: "deferred" },
			},
		}),
	);
	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(
		usageStatsPath(agentDir),
		JSON.stringify({
			version: 1,
			updatedAt: "2026-12-10T00:00:00.000Z",
			skills: {},
			mcp: { biomcp: { count: 3, lastUsedAt: "2026-12-01T00:00:00.000Z" } },
			connectors: { biomcp: { count: 2, lastUsedAt: "2026-12-10T00:00:00.000Z" } },
			commands: {},
		}),
	);
	const handlers = createSettingsHandlers(makeCtx(agentDir));
	const list = (await handlers["settings.listIntegrations"]?.()) as Array<{
		id: string;
		kind: string;
		usageCount?: number;
		lastUsedAt?: string | null;
	}>;
	const mcpEntries = list.filter((item) => item.kind === "mcp");
	expect(mcpEntries.find((item) => item.id === "biomcp")).toMatchObject({
		usageCount: 5,
		lastUsedAt: "2026-12-10T00:00:00.000Z",
	});
	expect(mcpEntries.find((item) => item.id === "unused")).toMatchObject({
		usageCount: 0,
		lastUsedAt: null,
	});
});

it("lists idle external skills & MCPs sorted properly, excludes builtin & active, and cleans up safely", async ({
	onTestFinished,
}) => {
	const agentDir = await mkdtemp(join(tmpdir(), "idle-cleanup-"));
	onTestFinished(() => rm(agentDir, { recursive: true, force: true }));
	const mcpFile = await seedCleanupFixture(agentDir);
	const reloadMcpSessions = vi.fn(async () => undefined);
	const handlers = usageSettings(
		makeCtx(agentDir, {
			backend: {
				sessions: {
					reloadMcpSessions,
					listSlashCommandsForCwd: async () => [
						{
							name: "skill:builtin-skill",
							description: "Builtin skill",
							source: "skill",
							supported: true,
							skill: {
								name: "builtin-skill",
								source: "builtin",
								path: join(agentDir, "skills", "builtin-skill", "SKILL.md"),
							},
						},
					],
				} as never,
			},
		}),
	);
	const report = (await handlers["settings.getUsageStats"]?.()) as {
		cleanupCandidates?: Array<{ id: string; kind: string }>;
	};
	const ids = report.cleanupCandidates?.map((c) => `${c.kind}:${c.id}`) ?? [];
	expect(ids).toEqual(["skill:zero-skill", "mcp:zeroMcp", "skill:stale-skill", "mcp:staleMcp"]);

	const cleanup = handlers["settings.cleanupIdleCapability"];
	await expect(cleanup?.({ kind: "mcp", id: "zeroMcp", action: "disable" })).resolves.toMatchObject({
		ok: true,
	});
	expect(JSON.parse(await readFile(mcpFile, "utf8")).mcpServers.zeroMcp.enabled).toBe(false);
	await expect(cleanup?.({ kind: "mcp", id: "staleMcp", action: "remove" })).resolves.toMatchObject({
		ok: true,
	});
	expect(JSON.parse(await readFile(mcpFile, "utf8")).mcpServers.staleMcp).toBeUndefined();
	await expect(cleanup?.({ kind: "skill", id: "zero-skill", action: "remove" })).resolves.toMatchObject({
		ok: true,
	});
	expect(existsSync(join(agentDir, "skills", "zero-skill"))).toBe(false);
	await expect(cleanup?.({ kind: "skill", id: "stale-skill", action: "disable" })).rejects.toMatchObject({
		code: "UNSUPPORTED",
	});
	await expect(cleanup?.({ kind: "skill", id: "builtin-skill", action: "remove" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(cleanup?.({ kind: "mcp", id: "activeMcp", action: "remove" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(cleanup?.({ kind: "skill", id: "../etc", action: "remove" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	expect(reloadMcpSessions).toHaveBeenCalledTimes(3);
});

it("red-team: blocks unmanaged/symlinked skills, symlinked mcp.json, protected defaultCwd, and degrades listIntegrations on unreadable stats", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "idle-redteam-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const outside = join(root, "outside");
	await mkdir(join(agentDir, "skills", "unmanaged"), { recursive: true });
	await mkdir(outside, { recursive: true });
	await writeFile(join(agentDir, "skills", "unmanaged", "notes.txt"), "keep");
	await writeFile(join(outside, "SKILL.md"), "---\nname: outside\n---\n");
	await symlink(
		outside,
		join(agentDir, "skills", "sym-skill"),
		process.platform === "win32" ? "junction" : undefined,
	);
	await writeFile(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { idleMcp: { command: "node", exposure: "deferred" } } }),
	);
	// Make usage-stats.json unreadable (directory) -> listIntegrations must degrade gracefully
	await mkdir(usageStatsPath(agentDir), { recursive: true });
	const settingsHandlers = createSettingsHandlers(makeCtx(agentDir, { defaultCwd: homedir() }));
	const integrations = (await settingsHandlers["settings.listIntegrations"]?.()) as Array<{
		id: string;
		kind: string;
		usageCount?: number;
	}>;
	expect(integrations.find((item) => item.id === "idleMcp")).toMatchObject({ usageCount: 0 });
	await rm(usageStatsPath(agentDir), { recursive: true, force: true });

	const usageHandlers = usageSettings(
		makeCtx(agentDir, {
			defaultCwd: homedir(),
			backend: { projectTrust: { read: () => ({ trusted: true }) } as never },
		}),
	);
	const cleanup = usageHandlers["settings.cleanupIdleCapability"];
	await expect(cleanup?.({ kind: "skill", id: "unmanaged", action: "remove" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(cleanup?.({ kind: "skill", id: "sym-skill", action: "remove" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(cleanup?.({ kind: "mcp", id: "__proto__", action: "remove" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	expect(existsSync(join(agentDir, "skills", "unmanaged", "notes.txt"))).toBe(true);
	expect(existsSync(join(outside, "SKILL.md"))).toBe(true);

	// Symlinked mcp.json must fail closed with INVALID_PATH
	const extMcp = join(root, "ext-mcp.json");
	await writeFile(extMcp, JSON.stringify({ mcpServers: { idleMcp: { command: "node" } } }));
	await rm(join(agentDir, "mcp.json"));
	await symlink(extMcp, join(agentDir, "mcp.json"));
	await expect(cleanup?.({ kind: "mcp", id: "idleMcp", action: "remove" })).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});
