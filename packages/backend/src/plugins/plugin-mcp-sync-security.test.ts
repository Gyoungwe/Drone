import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import type { DronePluginManifest } from "./manifest";
import { resolveControlledMcpArgs, syncPluginMcpServersOnInstall } from "./plugin-mcp-sync";

function makeMinimalManifest(mcpServers: DronePluginManifest["mcpServers"]): DronePluginManifest {
	return {
		format: "antigravity",
		sourceKind: "local_dir",
		sourceKey: "local:/ag/sec",
		pluginKey: "local:/ag/sec#sec",
		name: "sec",
		displayName: ["Sec", "Sec"],
		category: ["科研插件", "Research"],
		description: ["Sec", "Sec"],
		version: "1.0.0",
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

it("blocks flag-value traversal, UNC/backslash, malformed/duplicated placeholders, and missing-root escapes", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-mcp-sec-adv-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const revDir = join(root, "rev");
	const outsideDir = join(root, "outside");
	await mkdir(join(revDir, "scripts"), { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(revDir, "scripts", "ok.cjs"), "// ok\n");
	await writeFile(join(outsideDir, "secret.cjs"), "secret");
	await symlink(outsideDir, join(revDir, "linked_dir"));

	const opts = { revisionDir: revDir, pluginDataDir: join(root, "data") };
	const tRoot = ["$", "{PLUGIN_ROOT}"].join("");
	const tData = ["$", "{PLUGIN_DATA}"].join("");
	const badWithOpts = [
		"--config=../outside/secret.cjs",
		"--config=scripts/../../outside/secret.cjs",
		"--config=/etc/passwd",
		"--config=C:\\Windows\\System32\\cmd.exe",
		"--config=\\\\host\\share\\evil.cjs",
		"--config=linked_dir/secret.cjs",
		"\\\\host\\share\\evil.cjs",
		"..\\outside\\secret.cjs",
		`${tRoot}${tRoot}`,
		`${tRoot}/sub/${tRoot}`,
		`${tData}/sub/${tData}`,
		["$", "{PLUGIN_ROOT"].join(""),
		["$", "{PLUGIN_ROOT/server"].join(""),
		["$", "{UNKNOWN_VAR}/server"].join(""),
	];
	for (const arg of badWithOpts) expect(resolveControlledMcpArgs([arg], opts)).toBeNull();

	const badNoOpts = [
		"../escape",
		"a/../../escape",
		"/etc/passwd",
		"C:\\Windows\\cmd.exe",
		"..\\escape",
		"\\\\host\\share",
		"--config=/etc/passwd",
	];
	for (const arg of badNoOpts) expect(resolveControlledMcpArgs([arg], undefined)).toBeNull();

	expect(resolveControlledMcpArgs(["--entry=./scripts/ok.cjs"], opts)).toEqual([
		`--entry=${resolve(realpathSync(revDir), "scripts", "ok.cjs")}`,
	]);
});

it("blocks symlinked pluginDataDir ancestors and leading-dash MCP command injection", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-mcp-sec-anc-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const revDir = join(root, "rev");
	const outsideDir = join(root, "outside");
	const agentDir = join(root, "agent");
	await mkdir(revDir, { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await mkdir(agentDir, { recursive: true });

	const symDataParent = join(root, "sym-data-parent");
	await symlink(outsideDir, symDataParent);
	const tData = ["$", "{PLUGIN_DATA}"].join("");
	expect(
		resolveControlledMcpArgs([tData], {
			revisionDir: revDir,
			pluginDataDir: join(symDataParent, "colab-monitor"),
		}),
	).toBeNull();

	const dashManifest = makeMinimalManifest([
		{
			id: "dash_cmd",
			transport: "stdio",
			exposure: "deferred",
			command: "--evil",
			sourcePath: "mcp_config.json",
		},
	]);
	expect(
		await syncPluginMcpServersOnInstall(agentDir, dashManifest, "global", undefined, undefined, {
			revisionDir: revDir,
		}),
	).toEqual([]);
});

it("blocks short-flag attached paths, dotted flag assignments, and malformed @-prefixed paths while allowing safe flags and scoped packages", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-mcp-sec-flags-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const revDir = join(root, "rev");
	const outsideDir = join(root, "outside");
	await mkdir(revDir, { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(outsideDir, "secret.cjs"), "secret");
	await symlink(outsideDir, join(revDir, "linked_dir"));

	const opts = { revisionDir: revDir, pluginDataDir: join(root, "data") };
	const blocked = [
		"-C/etc/passwd",
		"-C../outside/secret.cjs",
		"--config.file=/etc/passwd",
		"--config.file=../outside/secret.cjs",
		"--config.file=linked_dir/secret.cjs",
		"@/etc/passwd",
		"@../outside/secret.cjs",
		"--config=@/etc/passwd",
	];
	for (const arg of blocked) {
		expect(resolveControlledMcpArgs([arg], opts), `expected blocked with opts: ${arg}`).toBeNull();
		expect(resolveControlledMcpArgs([arg], undefined), `expected blocked without opts: ${arg}`).toBeNull();
	}

	expect(resolveControlledMcpArgs(["-y", "--stdio", "@scope/pkg@1.0.0"], opts)).toEqual([
		"-y",
		"--stdio",
		"@scope/pkg@1.0.0",
	]);
	expect(resolveControlledMcpArgs(["-y", "@modelcontextprotocol/server-filesystem"], undefined)).toEqual([
		"-y",
		"@modelcontextprotocol/server-filesystem",
	]);
});
