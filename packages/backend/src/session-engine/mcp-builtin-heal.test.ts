import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { McpService } from "../mcp/service";
import { installCatalogConnector } from "../nsh-host/handlers/connectors-catalog";
import { createNshRouter } from "../nsh-host/router";
import type { NshHostContext } from "../nsh-host/types";
import { ensureBuiltinMcpEnabled } from "./mcp-config";

const tempDirs: string[] = [];

function makeTempAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mcp-heal-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("removes stale -builtin:mcp and deletes empty extensions key while preserving other fields", () => {
	const agentDir = makeTempAgentDir();
	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			defaultProvider: "anthropic",
			defaultTools: ["read", "tool_search"],
			extensions: ["-builtin:mcp"],
		}),
		"utf8",
	);

	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(true);

	const updated = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
	expect(updated).toEqual({
		defaultProvider: "anthropic",
		defaultTools: ["read", "tool_search"],
	});
	expect("extensions" in updated).toBe(false);
	if (process.platform !== "win32") {
		expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
	}
});

it("removes only -builtin:mcp and preserves other extension entries", () => {
	const agentDir = makeTempAgentDir();
	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			extensions: ["-builtin:mcp", "./other.ts"],
			theme: "dark",
		}),
		"utf8",
	);

	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(true);

	const updated = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
	expect(updated).toEqual({
		extensions: ["./other.ts"],
		theme: "dark",
	});
});

it("preserves -builtin:mcp when packages contains pi-mcp-adapter (string or object source)", () => {
	const agentDir1 = makeTempAgentDir();
	const p1 = join(agentDir1, "settings.json");
	writeFileSync(
		p1,
		JSON.stringify({
			packages: ["npm:pi-mcp-adapter@1.2.3"],
			extensions: ["-builtin:mcp"],
		}),
		"utf8",
	);
	expect(ensureBuiltinMcpEnabled(agentDir1)).toBe(false);
	expect(JSON.parse(readFileSync(p1, "utf8")).extensions).toEqual(["-builtin:mcp"]);

	const agentDir2 = makeTempAgentDir();
	const p2 = join(agentDir2, "settings.json");
	writeFileSync(
		p2,
		JSON.stringify({
			packages: [{ source: "git:github.com/example/PI-MCP-custom" }],
			extensions: ["-builtin:mcp"],
		}),
		"utf8",
	);
	expect(ensureBuiltinMcpEnabled(agentDir2)).toBe(false);
	expect(JSON.parse(readFileSync(p2, "utf8")).extensions).toEqual(["-builtin:mcp"]);
});

it("preserves -builtin:mcp when explicit extension entry or extensions/ directory has third-party MCP", () => {
	const agentDir1 = makeTempAgentDir();
	const p1 = join(agentDir1, "settings.json");
	writeFileSync(
		p1,
		JSON.stringify({
			extensions: ["-builtin:mcp", "./custom/pi-mcp-adapter.ts"],
		}),
		"utf8",
	);
	expect(ensureBuiltinMcpEnabled(agentDir1)).toBe(false);
	expect(JSON.parse(readFileSync(p1, "utf8")).extensions).toEqual([
		"-builtin:mcp",
		"./custom/pi-mcp-adapter.ts",
	]);

	const agentDir2 = makeTempAgentDir();
	const p2 = join(agentDir2, "settings.json");
	mkdirSync(join(agentDir2, "extensions"), { recursive: true });
	writeFileSync(join(agentDir2, "extensions", "pi-mcp-adapter.ts"), "// third party\n", "utf8");
	writeFileSync(p2, JSON.stringify({ extensions: ["-builtin:mcp"] }), "utf8");
	expect(ensureBuiltinMcpEnabled(agentDir2)).toBe(false);
	expect(JSON.parse(readFileSync(p2, "utf8")).extensions).toEqual(["-builtin:mcp"]);
});

it("returns false without throwing when settings.json is missing, a directory, or corrupted JSON", () => {
	const missingDir = makeTempAgentDir();
	expect(ensureBuiltinMcpEnabled(missingDir)).toBe(false);

	const corruptDir = makeTempAgentDir();
	const corruptPath = join(corruptDir, "settings.json");
	writeFileSync(corruptPath, "{broken json", "utf8");
	expect(ensureBuiltinMcpEnabled(corruptDir)).toBe(false);
	expect(readFileSync(corruptPath, "utf8")).toBe("{broken json");

	const dirAsFile = makeTempAgentDir();
	mkdirSync(join(dirAsFile, "settings.json"));
	expect(ensureBuiltinMcpEnabled(dirAsFile)).toBe(false);
});

it("is idempotent and does not rewrite settings.json on subsequent calls", () => {
	const agentDir = makeTempAgentDir();
	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ extensions: ["-builtin:mcp"], keep: 1 }), "utf8");

	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(true);
	const firstStat = statSync(settingsPath);
	const firstRaw = readFileSync(settingsPath, "utf8");

	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(false);
	const secondStat = statSync(settingsPath);
	expect(secondStat.ino).toBe(firstStat.ino);
	expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);
	expect(readFileSync(settingsPath, "utf8")).toBe(firstRaw);
});

it("self-heals before reloadMcpSessions when installing via installCatalogConnector", async () => {
	const agentDir = makeTempAgentDir();
	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ extensions: ["-builtin:mcp"] }), "utf8");

	let healedBeforeReload = false;
	const reloadMcpSessions = vi.fn(async () => {
		const current = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		healedBeforeReload = !("extensions" in current);
	});
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		emitEvent: () => undefined,
		backend: {
			sessions: { reloadMcpSessions } as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
	};

	await installCatalogConnector(ctx, {
		id: "context7",
		name: "context7",
		transport: "streamable-http",
		url: "https://mcp.context7.com/mcp",
	});

	expect(reloadMcpSessions).toHaveBeenCalledTimes(1);
	expect(healedBeforeReload).toBe(true);
});

it("self-heals before onServerEnabled when enabling a server via McpService", async () => {
	const agentDir = makeTempAgentDir();
	const settingsPath = join(agentDir, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ extensions: ["-builtin:mcp"] }), "utf8");
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				demo: { url: "https://example.com/mcp", enabled: false },
			},
		}),
		"utf8",
	);

	let healedBeforeReload = false;
	const onServerEnabled = vi.fn(async () => {
		const current = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		healedBeforeReload = !("extensions" in current);
	});
	const service = new McpService({ agentDir, homeDir: agentDir, onServerEnabled });

	await service.setServerEnabled("demo", true);

	expect(onServerEnabled).toHaveBeenCalledTimes(1);
	expect(healedBeforeReload).toBe(true);
});

it("seals one-time migration with 0600 marker and never silently removes user -builtin:mcp or !builtin:mcp afterwards", async () => {
	const agentDir = makeTempAgentDir();
	const settingsPath = resolve(agentDir, "settings.json");
	const markerPath = resolve(agentDir, "drone", "mcp-migration", "builtin-heal.done");

	// Initial one-time migration on a clean settings.json seals the marker.
	writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }), "utf8");
	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(false);
	expect(existsSync(markerPath)).toBe(true);
	if (process.platform !== "win32") {
		expect(statSync(markerPath).mode & 0o777).toBe(0o600);
	}

	// User explicitly disables builtin MCP after migration seal.
	writeFileSync(settingsPath, JSON.stringify({ extensions: ["-builtin:mcp"], theme: "dark" }), "utf8");
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { demo: { url: "https://example.com/mcp", enabled: false } } }),
		"utf8",
	);

	// Direct heal call must be a no-op.
	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(false);
	expect(JSON.parse(readFileSync(settingsPath, "utf8")).extensions).toEqual(["-builtin:mcp"]);

	// Connector install, McpService toggle, and settings RPC must all preserve -builtin:mcp.
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		extensionRoots: [],
		emitEvent: () => undefined,
		backend: {
			sessions: {
				reloadMcpSessions: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
	};
	await installCatalogConnector(ctx, {
		id: "context7",
		name: "context7",
		transport: "streamable-http",
		url: "https://mcp.context7.com/mcp",
	});
	expect(JSON.parse(readFileSync(settingsPath, "utf8")).extensions).toEqual(["-builtin:mcp"]);

	const service = new McpService({ agentDir, homeDir: agentDir });
	await service.setServerEnabled("demo", true);
	expect(JSON.parse(readFileSync(settingsPath, "utf8")).extensions).toEqual(["-builtin:mcp"]);

	const router = createNshRouter(ctx);
	await router.invoke("settings.toggleIntegration", ["demo", true]);
	expect(JSON.parse(readFileSync(settingsPath, "utf8")).extensions).toEqual(["-builtin:mcp"]);

	// Same protection for !builtin:mcp.
	writeFileSync(settingsPath, JSON.stringify({ extensions: ["!builtin:mcp"] }), "utf8");
	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(false);
	expect(JSON.parse(readFileSync(settingsPath, "utf8")).extensions).toEqual(["!builtin:mcp"]);
});

it("seals on a fresh agentDir without settings.json so a later user -builtin:mcp is preserved", () => {
	const agentDir = makeTempAgentDir();
	const settingsPath = join(agentDir, "settings.json");
	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(false);
	expect(existsSync(join(agentDir, "drone", "mcp-migration", "builtin-heal.done"))).toBe(true);

	writeFileSync(settingsPath, JSON.stringify({ extensions: ["-builtin:mcp"] }), "utf8");
	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(false);
	expect(JSON.parse(readFileSync(settingsPath, "utf8")).extensions).toEqual(["-builtin:mcp"]);
});

it.runIf(process.platform !== "win32")("writes the seal marker without following a planted symlink", () => {
	const agentDir = makeTempAgentDir();
	const markerDir = join(agentDir, "drone", "mcp-migration");
	const markerPath = join(markerDir, "builtin-heal.done");
	const outside = join(agentDir, "outside-marker");
	mkdirSync(markerDir, { recursive: true });
	symlinkSync(outside, markerPath);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }), "utf8");

	expect(ensureBuiltinMcpEnabled(agentDir)).toBe(false);
	expect(existsSync(outside)).toBe(false);
	expect(lstatSync(markerPath).isFile()).toBe(true);
	expect(statSync(markerPath).mode & 0o777).toBe(0o600);
});
