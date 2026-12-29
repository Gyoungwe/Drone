import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverLocalAntigravityPlugins } from "./local-ag-discovery";
import { isIsolatedCredentialSkill, withManagedCredentialsNotice } from "./managed-env-hint";
import type { DronePluginManifest } from "./manifest";
import {
	resolveControlledMcpArgs,
	syncPluginMcpServersOnInstall,
	VIRTUAL_VIEWER_MCP_IDS,
} from "./plugin-mcp-sync";
import { PluginRegistryStore } from "./registry";
import { SCIENCE_PROVIDERS } from "./science-providers";
import type { SafeSourceFile } from "./source-tree";

function makeManifest(mcpServers: DronePluginManifest["mcpServers"]): DronePluginManifest {
	return {
		format: "antigravity",
		sourceKind: "local_dir",
		sourceKey: "local:/ag/test",
		pluginKey: "local:/ag/test#test",
		name: "test",
		displayName: ["Test", "Test"],
		category: ["科研插件", "Research"],
		description: ["Test", "Test"],
		version: "1.1.0",
		license: "Apache-2.0",
		prompts: [],
		commands: [],
		skills: [],
		providers: [],
		mcpServers,
		sidecars: [],
		domains: [],
		executableFiles: [],
		writePermissions: [],
		risks: [],
	};
}

async function seedScientificLiteratureDir(pluginsDir: string) {
	const slDir = join(pluginsDir, "scientific-literature");
	await mkdir(join(slDir, "skills", "citation_checker"), { recursive: true });
	await mkdir(join(slDir, "skills", "credentials"), { recursive: true });
	await mkdir(join(slDir, "sidecars", "citations_viewer"), { recursive: true });
	await mkdir(join(slDir, "sidecars", "curated_dataset_viewer"), { recursive: true });
	await writeFile(
		join(slDir, "plugin.json"),
		JSON.stringify({ name: "scientific-literature", displayName: "Scientific Literature", version: "1.1.0" }),
	);
	await writeFile(
		join(slDir, "LICENSE"),
		`Apache License\nVersion 2.0, January 2004\n${"terms ".repeat(2000)}`,
	);
	await writeFile(
		join(slDir, "auth.json"),
		JSON.stringify({ providers: { ncbi: { env: { NCBI_API_KEY: "SUPER_SECRET_NEVER_READ" } } } }),
	);
	await writeFile(
		join(slDir, "mcp_config.json"),
		JSON.stringify({
			mcpServers: { citations_viewer_mcp: { command: "node" }, dataset_viewer: { command: "node" } },
		}),
	);
	await writeFile(join(slDir, "skills", "citation_checker", "SKILL.md"), "# Citation Checker");
	await writeFile(join(slDir, "skills", "credentials", "SKILL.md"), "# Credentials");
	await writeFile(join(slDir, "sidecars", "citations_viewer", "sidecar.json"), "{}");
	await writeFile(join(slDir, "sidecars", "curated_dataset_viewer", "sidecar.json"), "{}");
}

async function seedColabAndSymlinks(root: string, pluginsDir: string, agentDir: string) {
	const colabDir = join(pluginsDir, "colab-monitor");
	await mkdir(join(colabDir, "skills", "colab-monitor"), { recursive: true });
	await writeFile(join(colabDir, "plugin.json"), JSON.stringify({ name: "colab-monitor", version: "0.7.1" }));
	await writeFile(join(colabDir, "LICENSE"), "MIT License\nPermission is hereby granted, free of charge");
	await writeFile(
		join(colabDir, "mcp_config.json"),
		JSON.stringify({ mcpServers: { colab: { command: "uv" } } }),
	);
	await writeFile(join(colabDir, "skills", "colab-monitor", "SKILL.md"), "# Colab");

	const dirLinkType = process.platform === "win32" ? "junction" : "dir";
	const externalDir = join(root, "external");
	await mkdir(externalDir, { recursive: true });
	await writeFile(join(externalDir, "plugin.json"), JSON.stringify({ name: "evil-symlink" }));
	await symlink(externalDir, join(pluginsDir, "symlinked-plugin"), dirLinkType);
	const symManifestDir = join(pluginsDir, "symlinked-manifest");
	await mkdir(symManifestDir, { recursive: true });
	await symlink(join(externalDir, "plugin.json"), join(symManifestDir, "plugin.json"));

	new PluginRegistryStore(agentDir).writeLocked({
		plugins: [
			{
				installId: "colab-1",
				pluginKey: `local:${colabDir}#colab-monitor`,
				sourceKey: `local:${colabDir}`,
				sourceKind: "local_dir",
				revision: "r1",
				activeRevision: "r1",
				scope: "global",
				enabled: true,
				disabledProjects: [],
				disabledSkillIds: [],
				installedAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
				manifest: makeManifest([]),
			},
		],
		componentOwners: {},
	});
}

it("B4: treats citations_viewer_mcp and dataset_viewer as virtual viewer MCPs", async ({
	onTestFinished,
}) => {
	expect(VIRTUAL_VIEWER_MCP_IDS.has("citations_viewer_mcp")).toBe(true);
	expect(VIRTUAL_VIEWER_MCP_IDS.has("dataset_viewer")).toBe(true);
	expect(VIRTUAL_VIEWER_MCP_IDS.has("citations_viewer")).toBe(true);
	expect(VIRTUAL_VIEWER_MCP_IDS.has("curated_dataset_viewer")).toBe(true);

	const root = await mkdtemp(join(tmpdir(), "drone-mcp-viewer-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const revDir = join(root, "rev");
	await mkdir(agentDir, { recursive: true });
	await mkdir(join(revDir, "sidecars", "citations_viewer", "dist"), { recursive: true });
	const manifest = makeManifest([
		{
			id: "citations_viewer_mcp",
			transport: "stdio",
			exposure: "deferred",
			command: "node",
			args: ["sidecars/citations_viewer/dist/mcp_entry.cjs"],
			sourcePath: "mcp_config.json",
		},
		{
			id: "dataset_viewer",
			transport: "stdio",
			exposure: "deferred",
			command: "node",
			args: ["sidecars/curated_dataset_viewer/dist/mcp_entry.cjs"],
			sourcePath: "mcp_config.json",
		},
	]);
	const written = await syncPluginMcpServersOnInstall(agentDir, manifest, "global", undefined, undefined, {
		revisionDir: revDir,
	});
	expect(written).toEqual([]);
	expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
});

it("B3: expands PLUGIN_ROOT, PLUGIN_DATA, and safe plugin-relative args", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-mcp-expand-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const revDir = join(root, "rev");
	const dataDir = join(root, "plugin-data", "colab-monitor");
	await mkdir(agentDir, { recursive: true });
	await mkdir(join(revDir, "server"), { recursive: true });
	await mkdir(join(revDir, "scripts"), { recursive: true });
	await writeFile(join(revDir, "scripts", "entry.cjs"), "// ok\n");
	const manifest = makeManifest([
		{
			id: "colab",
			transport: "stdio",
			exposure: "deferred",
			command: "uv",
			args: [
				"--directory",
				["$", "{PLUGIN_ROOT}/server"].join(""),
				"run",
				"python",
				"server.py",
				"--data-dir",
				["$", "{PLUGIN_DATA}"].join(""),
			],
			sourcePath: "mcp_config.json",
		},
		{
			id: "local_node",
			transport: "stdio",
			exposure: "deferred",
			command: "node",
			args: ["./scripts/entry.cjs", "--mode=stdio"],
			sourcePath: "mcp_config.json",
		},
	]);
	const written = await syncPluginMcpServersOnInstall(agentDir, manifest, "global", undefined, undefined, {
		revisionDir: revDir,
		pluginDataDir: dataDir,
	});
	expect(written).toEqual(["colab", "local_node"]);
	const mcp = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, { command: string; args: string[] }>;
	};
	const realRevDir = realpathSync(revDir);
	expect(mcp.mcpServers.colab?.args[1]).toBe(resolve(realRevDir, "server"));
	expect(mcp.mcpServers.colab?.args[6]).toBe(resolve(dataDir));
	expect(mcp.mcpServers.local_node?.args[0]).toBe(resolve(realRevDir, "scripts", "entry.cjs"));
	expect(mcp.mcpServers.local_node?.args[1]).toBe("--mode=stdio");
});

it("B3: blocks traversal, absolute escapes, symlinks, NUL/control chars, and missing roots", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-mcp-sec-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const revDir = join(root, "rev");
	const outsideDir = join(root, "outside");
	await mkdir(join(revDir, "scripts"), { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(outsideDir, "secret.cjs"), "secret");
	await symlink(join(outsideDir, "secret.cjs"), join(revDir, "scripts", "link.cjs"));
	await symlink(outsideDir, join(revDir, "linked_dir"));

	const opts = { revisionDir: revDir, pluginDataDir: join(root, "data") };
	const badCases: readonly string[][] = [
		[["$", "{PLUGIN_ROOT}/../outside/secret.cjs"].join("")],
		[["$", "{PLUGIN_DATA}/../escape"].join("")],
		[["$", "{PLUGIN_ROOT}/%2e%2e/outside/secret.cjs"].join("")],
		["../outside/secret.cjs"],
		["scripts/../../outside/secret.cjs"],
		["/etc/passwd"],
		["C:\\Windows\\System32\\cmd.exe"],
		["scripts/entry.cjs\0evil"],
		["scripts/entry.cjs\nrm -rf /"],
		["scripts/link.cjs"],
		["linked_dir/secret.cjs"],
		[["$", "{PLUGIN_ROOT}/linked_dir/secret.cjs"].join("")],
	];
	for (const args of badCases) expect(resolveControlledMcpArgs(args, opts)).toBeNull();
	expect(resolveControlledMcpArgs([["$", "{PLUGIN_ROOT}/server"].join("")], undefined)).toBeNull();
	expect(resolveControlledMcpArgs(["-y", "@scope/mcp-pkg"], opts)).toEqual(["-y", "@scope/mcp-pkg"]);
});

describe("B6: managed-env-hint notice coverage & credentials isolation", () => {
	it("injects host-managed credentials notice idempotently on local Antigravity skills", () => {
		const raw = [
			"---",
			"name: citation-checker",
			"---",
			"# Citation Checker",
			"Use the `credentials` skill to check `OPENALEX_API_KEY` in your `.env` file or `~/.env`.",
		].join("\n");
		const file: SafeSourceFile = {
			relativePath: "SKILL.md",
			content: Buffer.from(raw, "utf8"),
			sizeBytes: Buffer.byteLength(raw),
			sha256: "orig",
		};
		const first = withManagedCredentialsNotice("citation_checker", file);
		expect(first.content.toString("utf8")).toContain("<!-- drone-host-managed-credentials -->");
		expect(first.content.toString("utf8").startsWith("---\nname: citation-checker\n---\n")).toBe(true);
		expect(withManagedCredentialsNotice("citation_checker", first)).toBe(first);

		const agRaw = "---\nname: alphagenome-model\n---\nVerify safely via `credentials` before any RPC.";
		const agFile: SafeSourceFile = {
			relativePath: "SKILL.md",
			content: Buffer.from(agRaw, "utf8"),
			sizeBytes: Buffer.byteLength(agRaw),
			sha256: "ag",
		};
		expect(withManagedCredentialsNotice("alphagenome_model", agFile).content.toString("utf8")).toContain(
			"<!-- drone-host-managed-credentials -->",
		);
	});

	it("marks credentials skill as isolated regardless of case, underscore, or path variants", () => {
		for (const v of [
			"credentials",
			"CREDENTIALS",
			"Credentials",
			"_credentials",
			"skills/credentials",
			"skills/CREDENTIALS/SKILL.md",
		]) {
			expect(isIsolatedCredentialSkill(v)).toBe(true);
		}
		expect(isIsolatedCredentialSkill("citation_checker")).toBe(false);
	});
});

it("B7 & B8: aligns alphagenome terms/guide URL and provides polite-email & crossref", () => {
	expect(SCIENCE_PROVIDERS.alphagenome?.keyGuideUrl).toBe("https://alphagenome.google/api");
	expect(SCIENCE_PROVIDERS.alphagenome?.privacyNote).toContain("https://alphagenome.google/terms");
	expect(SCIENCE_PROVIDERS.alphagenome?.forbiddenDomains).toContain("storage.googleapis.com");
	expect(SCIENCE_PROVIDERS["polite-email"]).toMatchObject({
		method: "email",
		delivery: "email_param",
		envKeys: ["USER_EMAIL"],
		required: false,
	});
	expect(SCIENCE_PROVIDERS["polite-email"]?.domains).toEqual(
		expect.arrayContaining(["api.unpaywall.org", "api.crossref.org", "eutils.ncbi.nlm.nih.gov"]),
	);
	expect(SCIENCE_PROVIDERS.crossref).toMatchObject({
		method: "api_key",
		delivery: "env",
		envKeys: ["CROSSREF_API_KEY"],
		required: false,
		domains: ["api.crossref.org"],
	});
});

it("Local AG discovery scans read-only, detects licenses, tracks alreadyImported, and blocks symlinks/secrets", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-ag-disc-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const pluginsDir = join(root, "plugins");
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	await seedScientificLiteratureDir(pluginsDir);
	await seedColabAndSymlinks(root, pluginsDir, agentDir);

	const found = await discoverLocalAntigravityPlugins({ pluginsDir, agentDir });
	expect(found.map((p) => p.pluginId)).toEqual(["colab-monitor", "scientific-literature"]);
	expect(JSON.stringify(found)).not.toContain("SUPER_SECRET_NEVER_READ");
	expect(found.find((p) => p.pluginId === "scientific-literature")).toMatchObject({
		version: "1.1.0",
		license: "Apache-2.0",
		skillCount: 1,
		mcpCount: 2,
		sidecarCount: 2,
		alreadyImported: false,
	});
	expect(found.find((p) => p.pluginId === "colab-monitor")).toMatchObject({
		version: "0.7.1",
		license: "MIT",
		skillCount: 1,
		mcpCount: 1,
		sidecarCount: 0,
		alreadyImported: true,
	});
	const dirLinkType = process.platform === "win32" ? "junction" : "dir";
	const symRoot = join(root, "sym-plugins-root");
	await symlink(pluginsDir, symRoot, dirLinkType);
	expect(await discoverLocalAntigravityPlugins({ pluginsDir: symRoot })).toEqual([]);
	const symParent = join(root, "sym-parent");
	await symlink(root, symParent, dirLinkType);
	expect(await discoverLocalAntigravityPlugins({ pluginsDir: join(symParent, "plugins") })).toEqual([]);
});
