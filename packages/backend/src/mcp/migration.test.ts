import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { initLogging } from "../log";
import {
	migrateMcpConfig,
	migrateSessionMcpConfig,
	readSessionMcpConfig,
} from "../session-engine/mcp-config";
import { McpService } from "./service";

const root = mkdtempSync(join(tmpdir(), "drone-mcp-parity-"));
afterEach(() => rmSync(root, { recursive: true, force: true }));
function setup() {
	const agentDir = join(root, "agent"),
		cwd = join(root, "work"),
		home = join(root, "home");
	for (const dir of [agentDir, join(cwd, ".pi"), home]) mkdirSync(dir, { recursive: true });
	return { agentDir, cwd, home };
}
it("migrates once, backs up exact bytes, preserves settings and agrees with isolated pi mcp list", async () => {
	const { agentDir, cwd, home } = setup();
	const path = join(agentDir, "mcp.json");
	const original = JSON.stringify({
		mcpServers: {
			fixture: {
				command: process.execPath,
				args: [resolve(__dirname, "../../test/fixtures/mcp/echo-server.mjs")],
			},
			offline: {
				command: "node",
				disabled: true,
				excludeTools: ["remove"],
				blockedTools: ["write*"],
				toolExposure: { writeFile: "direct" },
			},
		},
	});
	writeFileSync(path, original);
	const settings = join(agentDir, "settings.json");
	writeFileSync(settings, JSON.stringify({ theme: "light", defaultTools: ["+grep"] }));
	const backup = migrateMcpConfig(agentDir);
	expect(readFileSync(String(backup), "utf8")).toBe(original);
	expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
		theme: "light",
		defaultTools: ["+grep", "+tool_search"],
	});
	const config = JSON.parse(readFileSync(path, "utf8"));
	expect(config.mcpServers.offline).toEqual({
		command: "node",
		enabled: false,
		exposure: "deferred",
		toolExposure: { remove: "hidden", "write*": "hidden", writeFile: "hidden" },
	});
	expect(migrateMcpConfig(agentDir)).toBeUndefined();
	const cli = execFileSync(
		process.execPath,
		[
			resolve(__dirname, "../../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
			"mcp",
			"list",
		],
		{
			cwd,
			env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir },
			encoding: "utf8",
		},
	);
	const snapshot = await new McpService({ agentDir, homeDir: home }).getConfig();
	expect(snapshot.servers).toMatchObject([
		{ name: "fixture", disabled: false },
		{ name: "offline", disabled: true },
	]);
	expect(cli).toContain("fixture");
	expect(cli).toContain("echo");
	expect(cli).toContain("deferred");
	expect(cli).toContain("offline");
	expect(cli).toContain("disabled");
	delete config.mcpServers.offline.exposure;
	writeFileSync(path, JSON.stringify(config));
	expect(migrateMcpConfig(agentDir)).toBeUndefined();
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(config);
});
it("keeps hidden tools hidden when migrating project overrides and preserves explicit global exposure", () => {
	const { agentDir, cwd } = setup();
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				vault: { command: "node", blockedTools: ["danger"], exposure: "direct", transport: "stdio" },
			},
		}),
	);
	writeFileSync(
		join(cwd, ".pi/mcp.json"),
		JSON.stringify({ mcpServers: { vault: { toolExposure: { danger: "direct", safe: "direct" } } } }),
	);
	migrateSessionMcpConfig(agentDir, cwd, true);
	const config = readSessionMcpConfig(agentDir, cwd, true);
	expect(config.servers[0]?.config).toMatchObject({
		exposure: "direct",
		toolExposure: { danger: "hidden", safe: "direct" },
	});
	expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).defaultTools).toEqual([
		"+tool_search",
	]);
	expect(readFileSync(join(agentDir, "mcp.json"), "utf8")).not.toContain("transport");
});
it("respects trust before reading or migrating project servers and filters children", () => {
	const { agentDir, cwd } = setup();
	const path = join(cwd, ".pi/mcp.json");
	const raw = JSON.stringify({
		mcpServers: {
			local: { command: "node", disabled: true },
			other: { command: "node", exposure: "direct" },
		},
	});
	writeFileSync(path, raw);
	migrateSessionMcpConfig(agentDir, cwd, false);
	expect(readSessionMcpConfig(agentDir, cwd, false).servers).toEqual([]);
	expect(readFileSync(path, "utf8")).toBe(raw);
	migrateSessionMcpConfig(agentDir, cwd, true);
	expect(readSessionMcpConfig(agentDir, cwd, true, ["local"]).servers).toMatchObject([
		{ name: "local", config: { enabled: false, exposure: "deferred" } },
	]);
});
it("drops vaultWritePolicy without disabling the server or hiding write tools and logs once", () => {
	const { agentDir, cwd } = setup();
	const logs = join(root, "logs");
	initLogging(logs, "info");
	const path = join(cwd, ".pi/mcp.json");
	const name = "research-obsidian";
	const server = { command: "node", exposure: "deferred", toolExposure: { write_note: "direct" } };
	writeFileSync(
		path,
		JSON.stringify({ mcpServers: { [name]: { ...server, vaultWritePolicy: "managed-block-only" } } }),
	);
	migrateSessionMcpConfig(agentDir, cwd, true);
	const config = readSessionMcpConfig(agentDir, cwd, true);
	expect(config.servers).toMatchObject([{ name, config: server }]);
	expect(config.servers[0]?.config.enabled).not.toBe(false);
	expect(JSON.parse(readFileSync(path, "utf8")).mcpServers[name]).toEqual(server);
	expect(migrateMcpConfig(agentDir, cwd)).toBeUndefined();
	const lines = readdirSync(logs)
		.flatMap((file) => readFileSync(join(logs, file), "utf8").split("\n"))
		.filter((line) => line.includes("vaultWritePolicy"));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain(name);
	expect(lines[0]).toContain("managed-block-only");
	expect(lines[0]).toContain("已不限制写入");
});
