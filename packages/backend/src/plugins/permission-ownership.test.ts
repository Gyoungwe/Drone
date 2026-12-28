import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildBuiltinPackManifest, getSciencePack } from "./index";
import {
	clearPluginPermissions,
	listPluginPermissions,
	revokePluginPermission,
} from "./permission-ownership";
import { PluginRegistryStore } from "./registry";

function buildPluginRecord(
	installId: string,
	packId: string,
	mcpServers: readonly { id: string; transport: "stdio"; exposure: "deferred"; sourcePath: string }[],
) {
	const pack = getSciencePack(packId);
	if (!pack) throw new Error(`Missing built-in pack: ${packId}`);
	const manifest = buildBuiltinPackManifest(pack);
	return {
		installId,
		pluginKey: manifest.pluginKey,
		sourceKey: manifest.sourceKey,
		sourceKind: "builtin_pack" as const,
		revision: "rev1",
		activeRevision: "rev1",
		scope: "global" as const,
		enabled: true,
		disabledProjects: [],
		disabledSkillIds: [],
		installedAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		manifest: { ...manifest, mcpServers },
	};
}

async function setupFixture() {
	const root = await mkdtemp(join(tmpdir(), "drone-perm-ownership-"));
	const agentDir = join(root, "agent");
	await mkdir(join(agentDir, "drone"), { recursive: true });
	const sharedServer = {
		id: "shared_viewer",
		transport: "stdio" as const,
		exposure: "deferred" as const,
		sourcePath: "mcp_config.json",
	};
	const exclusiveServer = {
		id: "lit_exclusive_mcp",
		transport: "stdio" as const,
		exposure: "deferred" as const,
		sourcePath: "mcp_config.json",
	};
	new PluginRegistryStore(agentDir).writeLocked({
		plugins: [
			buildPluginRecord("inst_lit", "literature", [exclusiveServer, sharedServer]),
			buildPluginRecord("inst_bio", "compute", [sharedServer]),
		],
		componentOwners: {},
	});
	const permPath = join(agentDir, "drone", "permissions.json");
	await writeFile(
		permPath,
		JSON.stringify(
			{
				enabled: false,
				rules: {
					"*": "allow",
					mcp__lit_exclusive_mcp__search: "allow",
					mcp__shared_viewer__read: "allow",
					bash: {
						"node plugins/inst_lit/run.mjs": "allow",
						"*permissions.json*": "ask",
						"*workspaces.json*": "ask",
						"*auth.json*": "ask",
						"*trust.json*": "ask",
					},
				},
			},
			null,
			2,
		),
		"utf8",
	);
	return { root, agentDir, permPath };
}

describe("Plugin permission ownership & optimistic concurrency", () => {
	it("classifies rules into exclusive, shared, and system buckets and blocks non-exclusive revocations", async ({
		onTestFinished,
	}) => {
		const { root, agentDir } = await setupFixture();
		onTestFinished(() => rm(root, { recursive: true, force: true }));

		const listed = listPluginPermissions(agentDir, { installId: "inst_lit" });
		const exclusive = listed.rules.filter((r) => r.scope === "exclusive");
		const shared = listed.rules.filter((r) => r.scope === "shared");
		const system = listed.rules.filter((r) => r.scope === "system");

		expect(exclusive.map((r) => r.ruleId)).toEqual(
			expect.arrayContaining([
				"perm:mcp__lit_exclusive_mcp__search",
				"perm:bash:node plugins/inst_lit/run.mjs",
			]),
		);
		expect(exclusive.every((r) => r.revocable)).toBe(true);
		expect(shared.some((r) => r.ruleId === "perm:mcp__shared_viewer__read" && !r.revocable)).toBe(true);
		expect(system.some((r) => r.ruleId.includes("permissions.json") && !r.revocable)).toBe(true);

		// Attempting to revoke a shared or system rule must fail with FORBIDDEN
		expect(() =>
			revokePluginPermission(agentDir, {
				installId: "inst_lit",
				ruleId: "perm:mcp__shared_viewer__read",
				expectedMtimeMs: listed.mtimeMs,
			}),
		).toThrow(/exclusive/i);
	});

	it("enforces expectedMtimeMs optimistic concurrency, revokes/clears only exclusive rules, and preserves enabled flag", async ({
		onTestFinished,
	}) => {
		const { root, agentDir, permPath } = await setupFixture();
		onTestFinished(() => rm(root, { recursive: true, force: true }));

		const initial = listPluginPermissions(agentDir, { installId: "inst_lit" });

		// Stale mtime rejected with CONFLICT (no force overwrite)
		expect(() =>
			revokePluginPermission(agentDir, {
				installId: "inst_lit",
				ruleId: "perm:mcp__lit_exclusive_mcp__search",
				expectedMtimeMs: initial.mtimeMs - 1000,
			}),
		).toThrow(/changed on disk/i);

		// Valid single revoke succeeds and preserves `enabled: false`
		const revoked = revokePluginPermission(agentDir, {
			installId: "inst_lit",
			ruleId: "perm:mcp__lit_exclusive_mcp__search",
			expectedMtimeMs: initial.mtimeMs,
		});
		expect(revoked.ok).toBe(true);

		// Clear remaining exclusive rules
		const cleared = clearPluginPermissions(agentDir, {
			installId: "inst_lit",
			expectedMtimeMs: revoked.mtimeMs,
		});
		expect(cleared.ok).toBe(true);
		expect(cleared.clearedCount).toBe(1);

		const onDisk = JSON.parse(await readFile(permPath, "utf8")) as {
			enabled?: boolean;
			rules: Record<string, unknown>;
		};
		expect(onDisk.enabled).toBe(false);
		expect(onDisk.rules.mcp__lit_exclusive_mcp__search).toBeUndefined();
		expect(onDisk.rules.mcp__shared_viewer__read).toBe("allow");
		expect((onDisk.rules.bash as Record<string, string>)["*permissions.json*"]).toBe("ask");
	});
});

it("prevents installId prefix collisions, normalized MCP collisions, and case-bypassed system rules", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-perm-collision-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	await mkdir(join(agentDir, "drone"), { recursive: true });
	new PluginRegistryStore(agentDir).writeLocked({
		plugins: [
			buildPluginRecord("inst_lit", "literature", [
				{ id: "foo-bar", transport: "stdio", exposure: "deferred", sourcePath: "mcp_config.json" },
			]),
			buildPluginRecord("inst_lit_2", "compute", [
				{ id: "foo_bar", transport: "stdio", exposure: "deferred", sourcePath: "mcp_config.json" },
			]),
		],
		componentOwners: {},
	});
	const permPath = join(agentDir, "drone", "permissions.json");
	await writeFile(
		permPath,
		JSON.stringify({
			rules: {
				mcp__foo_bar__query: "allow",
				bash: {
					"run plugin:inst_lit_2": "allow",
					"node plugins/inst_lit/a.mjs && node plugins/inst_lit_2/b.mjs": "allow",
					"cat /tmp/PERMISSIONS.JSON": "allow",
				},
			},
		}),
		"utf8",
	);
	const listed = listPluginPermissions(agentDir, { installId: "inst_lit" });
	expect(listed.rules.filter((r) => r.scope === "exclusive")).toEqual([]);
	expect(listed.rules.find((r) => r.ruleId === "perm:mcp__foo_bar__query")?.scope).toBe("shared");
	expect(
		listed.rules.find(
			(r) => r.ruleId === "perm:bash:node plugins/inst_lit/a.mjs && node plugins/inst_lit_2/b.mjs",
		)?.scope,
	).toBe("shared");
	expect(listed.rules.find((r) => r.ruleId === "perm:bash:cat /tmp/PERMISSIONS.JSON")?.scope).toBe("system");
});
