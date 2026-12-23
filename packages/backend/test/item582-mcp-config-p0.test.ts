import { existsSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	addMcpServerStructured,
	formatMcpEntry,
	updateMcpServerStructured,
	validateHttpsUrl,
} from "../src/nsh-host/handlers/acp-detect";
import { browseConnectorCatalog, installCatalogConnector } from "../src/nsh-host/handlers/connectors-catalog";
import { createNshRouter } from "../src/nsh-host/router";
import type { NshHostContext } from "../src/nsh-host/types";
import {
	type McpReloadReceipt,
	type SessionResourceHost,
	SessionResourceService,
} from "../src/services/session-resources";
import type { RegisteredSession, SessionRegistry } from "../src/session/registry";
import type { AgentSession, SessionEngine } from "../src/session-engine/engine";
import { migrateMcpConfig, readSessionMcpConfig } from "../src/session-engine/mcp-config";
import { mcpSettings } from "../src/session-engine/mcp-settings";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeWorkspace(trusted = true) {
	const root = await mkdtemp(join(tmpdir(), "drone-i582-mcp-"));
	dirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(join(cwd, ".pi"), { recursive: true });
	const reloadMcpSessions = vi.fn(
		async (_targetCwd?: string): Promise<McpReloadReceipt> => ({
			reloaded: 1,
			deferred: 0,
			failed: [],
		}),
	);
	const projectTrust = Object.assign(Object.create(null), { read: () => ({ trusted }) });
	const ctx: NshHostContext = {
		backend: {
			projectTrust,
			sessions: { reloadMcpSessions } as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { root, agentDir, cwd, ctx, router: createNshRouter(ctx), reloadMcpSessions };
}

describe("I582-B1 P0-1: single safe mcp.json writer", () => {
	it("strips UTF-8 BOM, rejects non-object JSON without wiping, blocks symlinks, and enforces 0o600", async () => {
		const { root, agentDir } = await makeWorkspace(true);
		const mcpPath = join(agentDir, "mcp.json");
		// 1. BOM file works cleanly
		await writeFile(mcpPath, `\uFEFF${JSON.stringify({ mcpServers: { kept: { command: "node" } } })}\n`);
		const added = await addMcpServerStructured(agentDir, {
			name: "docs",
			transport: "https",
			url: "https://mcp.example.com/mcp",
		});
		expect(added.id).toBe("docs");
		const parsed = JSON.parse(await readFile(mcpPath, "utf8"));
		expect(parsed.mcpServers.kept).toBeDefined();
		expect(parsed.mcpServers.docs.url).toBe("https://mcp.example.com/mcp");
		if (process.platform !== "win32") {
			expect(statSync(mcpPath).mode & 0o777).toBe(0o600);
		}

		// 2. Non-object root JSON is rejected and never silently overwritten
		await writeFile(mcpPath, '["user-array-do-not-wipe"]\n');
		await expect(
			addMcpServerStructured(agentDir, {
				name: "second",
				transport: "https",
				url: "https://mcp2.example.com/mcp",
			}),
		).rejects.toThrow(/损坏|object/i);
		expect(await readFile(mcpPath, "utf8")).toBe('["user-array-do-not-wipe"]\n');

		// 3. Symlinked global mcp.json is rejected on add and catalog install
		const outside = join(root, "outside.json");
		await writeFile(outside, '{"mcpServers":{}}\n');
		await rm(mcpPath);
		symlinkSync(outside, mcpPath);
		await expect(
			addMcpServerStructured(agentDir, {
				name: "evil",
				transport: "https",
				url: "https://mcp3.example.com/mcp",
			}),
		).rejects.toThrow(/symlink/i);
		expect(await readFile(outside, "utf8")).toBe('{"mcpServers":{}}\n');
	});
});

describe("I582-B1 P0-2: dead code removal & pure OAuth connector listing", () => {
	it("removes shadowed mcpSettings.add() and lists OAuth connectors without spawning connections", async () => {
		const { agentDir } = await makeWorkspace(true);
		const api = mcpSettings(agentDir);
		expect("add" in api).toBe(false);
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					oauthSrv: { url: "https://oauth.example.com/mcp" },
					headerSrv: { url: "https://hdr.example.com/mcp", headers: { Authorization: "Bearer x" } },
					stdioSrv: { command: "node" },
				},
			}),
		);
		const connectors = await api.connectors();
		expect(connectors).toEqual([{ id: "oauthSrv", name: "oauthSrv", connected: false }]);
	});
});

describe("I582-B1 P0-3: project scope CRUD and untrusted guard", () => {
	it("supports project-scoped add/list/update/remove and returns targeted reload receipts", async () => {
		const { agentDir, cwd, router, reloadMcpSessions } = await makeWorkspace(true);
		const created = (await router.invoke("settings.addMcpServer", [
			{
				name: "proj-mcp",
				transport: "https",
				url: "https://proj.example.com/mcp",
				scope: "project",
				cwd,
				description: "Project server",
			},
		])) as { id: string; scope?: string; reload?: McpReloadReceipt };
		expect(created.scope).toBe("project");
		expect(created.reload).toEqual({ reloaded: 1, deferred: 0, failed: [] });
		expect(reloadMcpSessions).toHaveBeenLastCalledWith(realpathSync.native(cwd));

		const listGlobal = (await router.invoke("settings.listMcpServers", [])) as Array<{ id: string }>;
		expect(listGlobal.map((s) => s.id)).not.toContain("proj-mcp");
		const listProject = (await router.invoke("settings.listMcpServers", [cwd])) as Array<{
			id: string;
			scope?: string;
		}>;
		expect(listProject).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: "proj-mcp", scope: "project" })]),
		);

		const updated = (await router.invoke("settings.updateMcpServer", [
			"proj-mcp",
			{ exposure: "direct", scope: "project", cwd },
		])) as { exposure?: string; reload?: McpReloadReceipt };
		expect(updated.exposure).toBe("direct");
		expect(updated.reload).toEqual({ reloaded: 1, deferred: 0, failed: [] });

		const removed = (await router.invoke("settings.removeMcpServer", [
			{ id: "proj-mcp", scope: "project", cwd },
		])) as { ok: boolean; scope: string; reload?: McpReloadReceipt };
		expect(removed.ok).toBe(true);
		expect(removed.scope).toBe("project");
		expect(removed.reload).toEqual({ reloaded: 1, deferred: 0, failed: [] });
		expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
	});

	it("blocks project writes for untrusted projects", async () => {
		const { cwd, router } = await makeWorkspace(false);
		await expect(
			router.invoke("settings.addMcpServer", [
				{ name: "bad-proj", transport: "https", url: "https://example.com/mcp", scope: "project", cwd },
			]),
		).rejects.toMatchObject({ code: "UNTRUSTED_PROJECT" });
	});
});

describe("I582-B1 P0-3 & P1-1: catalog project hydration and reload receipts", () => {
	it("hydrates project-installed catalog connectors when cwd is provided", async () => {
		const { cwd, ctx } = await makeWorkspace(true);
		const installed = await installCatalogConnector(ctx, {
			id: "pubmed",
			name: "pubmed",
			transport: "streamable-http",
			url: "https://pubmed.example.com/mcp",
			scope: "project",
			cwd,
		});
		expect(installed.ok).toBe(true);
		expect(installed.reload).toEqual({ reloaded: 1, deferred: 0, failed: [] });
		const browseWithCwd = await browseConnectorCatalog(ctx, { source: "curated-research", cwd });
		const browseGlobal = await browseConnectorCatalog(ctx, { source: "curated-research" });
		expect(browseWithCwd.items.find((i) => i.id === "pubmed")?.installed).toBe(true);
		expect(browseGlobal.items.find((i) => i.id === "pubmed")?.installed).toBe(false);
	});

	it("returns structured { reloaded, deferred, failed } from SessionResourceService.reloadMcpSessions", async () => {
		const entries = new Map<string, RegisteredSession>();
		const addSession = (id: string, sessionCwd: string, busy: boolean) => {
			entries.set(id, {
				cwd: sessionCwd,
				session: { sessionId: id, isStreaming: busy, isCompacting: false } as unknown as AgentSession,
			} as RegisteredSession);
		};
		addSession("s-ok", "/tmp/p1", false);
		addSession("s-busy", "/tmp/p1", true);
		addSession("s-fail", "/tmp/p1", false);
		addSession("s-other", "/tmp/p2", false);
		const reload = vi.fn(async (s: AgentSession) => {
			if (s.sessionId === "s-fail") throw new Error("boom sk-1234567890abcdef");
		});
		const service = new SessionResourceService({
			options: {},
			registry: {
				list: () => [...entries.values()],
				get: (id: string) => entries.get(id),
			} as unknown as SessionRegistry,
			sessionEngine: { reload } as unknown as SessionEngine,
			projectLoader: {} as SessionResourceHost["projectLoader"],
			requireSession: (id: string) => {
				const found = entries.get(id);
				if (!found) throw new Error(`missing session ${id}`);
				return found;
			},
			log: { info: vi.fn(), warn: vi.fn() },
		} as unknown as SessionResourceHost);

		const receipt = await service.reloadMcpSessions("/tmp/p1");
		expect(receipt.reloaded).toBe(1);
		expect(receipt.deferred).toBe(1);
		expect(receipt.failed).toHaveLength(1);
		expect(receipt.failed[0]?.sessionId).toBe("s-fail");
		expect(reload).toHaveBeenCalledTimes(2);
	});
});

describe("I582-B1 P0-4: updateMcpServerStructured toggle safety, transport cleanup & loopback HTTP", () => {
	it("does not fail on existing PATH/PYTHONPATH/HTTPS_PROXY when toggling enabled/exposure and cleans opposite transport fields", async () => {
		const { agentDir } = await makeWorkspace(true);
		const mcpPath = join(agentDir, "mcp.json");
		await writeFile(
			mcpPath,
			JSON.stringify({
				mcpServers: {
					legacy: {
						command: "node",
						args: ["server.js"],
						cwd: "/tmp/work",
						env: { PATH: "/usr/bin", PYTHONPATH: "/opt/py", HTTPS_PROXY: "http://proxy:8080" },
						exposure: "deferred",
					},
				},
			}),
		);
		// Toggle enabled & exposure without touching env -> must succeed!
		const toggled = await updateMcpServerStructured(agentDir, "legacy", {
			enabled: false,
			exposure: "direct",
		});
		expect(toggled.enabled).toBe(false);
		expect(toggled.exposure).toBe("direct");

		// Switch stdio -> https: removes command, args, env, cwd
		await updateMcpServerStructured(agentDir, "legacy", {
			transport: "streamable-http",
			url: "https://mcp-remote.example.com/mcp",
			headers: { Authorization: "Bearer super-secret-token-1234" },
		});
		let raw = JSON.parse(await readFile(mcpPath, "utf8")).mcpServers.legacy;
		expect(raw.url).toBe("https://mcp-remote.example.com/mcp");
		expect(raw.command).toBeUndefined();
		expect(raw.args).toBeUndefined();
		expect(raw.env).toBeUndefined();
		expect(raw.cwd).toBeUndefined();

		// Switch https -> stdio: removes url, headers, oauth, auth
		raw.oauth = { callbackPort: 1234 };
		raw.auth = { provider: "github" };
		await writeFile(mcpPath, JSON.stringify({ mcpServers: { legacy: raw } }));
		await updateMcpServerStructured(agentDir, "legacy", {
			transport: "stdio",
			command: "node",
			args: ["new.js"],
		});
		raw = JSON.parse(await readFile(mcpPath, "utf8")).mcpServers.legacy;
		expect(raw.command).toBe("node");
		expect(raw.url).toBeUndefined();
		expect(raw.headers).toBeUndefined();
		expect(raw.oauth).toBeUndefined();
		expect(raw.auth).toBeUndefined();
	});

	it("allows controlled loopback HTTP only when explicitly opted in and blocks non-loopback HTTP & private SSRF", () => {
		expect(validateHttpsUrl("http://127.0.0.1:8765/mcp", { allowLoopback: true })).toBe(
			"http://127.0.0.1:8765/mcp",
		);
		expect(validateHttpsUrl("http://localhost:3000/mcp", { allowLoopback: true })).toBe(
			"http://localhost:3000/mcp",
		);
		expect(validateHttpsUrl("http://[::1]:8080/mcp", { allowLoopback: true })).toBe("http://[::1]:8080/mcp");
		expect(() => validateHttpsUrl("http://127.0.0.1:8765/mcp")).toThrow();
		expect(() => validateHttpsUrl("http://169.254.169.254/latest")).toThrow();
		expect(() => validateHttpsUrl("https://169.254.169.254/latest")).toThrow();
		expect(() => validateHttpsUrl("https://10.0.0.1/mcp")).toThrow();
		expect(() => validateHttpsUrl("http://example.com/mcp")).toThrow();
	});
});

describe("I582-B1 P0-5: read/write separation & no cross-layer global settings pollution", () => {
	it("keeps readSessionMcpConfig strictly read-only and keeps project migration out of global settings.json", async () => {
		const { agentDir, cwd } = await makeWorkspace(true);
		const projectMcp = join(cwd, ".pi", "mcp.json");
		const original = JSON.stringify({ mcpServers: { proj: { command: "node", disabled: true } } });
		await writeFile(projectMcp, original);

		readSessionMcpConfig(agentDir, cwd, true);
		expect(await readFile(projectMcp, "utf8")).toBe(original);
		expect(existsSync(join(agentDir, "settings.json"))).toBe(false);

		migrateMcpConfig(agentDir, cwd);
		expect(JSON.parse(await readFile(projectMcp, "utf8")).mcpServers.proj.enabled).toBe(false);
		expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
	});
});

describe("I582-B1 DTO sanitization, deferred default, error diagnostics & OAuth cleanup", () => {
	it("exposes masked headers/envKeys, defaults exposure to deferred, surfaces sanitized errors, and clears mcp-auth.json on remove", async () => {
		const { agentDir, router } = await makeWorkspace(true);
		const serverInput: Record<string, unknown> = {
			name: "secure-http",
			transport: "https",
			url: "https://secure.example.com/mcp",
			headers: { Authorization: "Bearer top-secret-value-9999", "X-Api-Key": "k-1234" },
			description: "Secure MCP",
		};
		serverInput["timeout"] = 15_000;
		await addMcpServerStructured(agentDir, serverInput);
		const entry = mcpSettings(agentDir)
			.list()
			.find((s) => s.name === "secure-http");
		if (!entry) throw new Error("expected secure-http entry");
		const view = formatMcpEntry(entry);
		expect(view.exposure).toBe("deferred");
		expect(view.timeout).toBe(15000);
		expect(view.description).toBe("Secure MCP");
		expect(view.headers).toEqual([
			{ key: "Authorization", isSet: true },
			{ key: "X-Api-Key", isSet: true },
		]);
		expect(JSON.stringify(view)).not.toContain("top-secret-value-9999");

		// Default exposure when omitted in mcp.json is deferred
		const defaultView = formatMcpEntry({
			name: "plain",
			scope: "global",
			source: join(agentDir, "mcp.json"),
			config: { command: "node", env: { MY_TOKEN: "secret-abc" }, cwd: "/tmp/app" },
		} as never);
		expect(defaultView.exposure).toBe("deferred");
		expect(defaultView.envKeys).toEqual([{ key: "MY_TOKEN", isSet: true }]);
		expect(defaultView.cwd).toBe("/tmp/app");
		expect(JSON.stringify(defaultView)).not.toContain("secret-abc");

		// listMcpTools surfaces sanitized real error instead of generic message
		await expect(router.invoke("settings.listMcpTools", ["nonexistent-server"])).rejects.toThrow(
			/Unknown MCP server/i,
		);

		// Removing server cleans up mcp-auth.json credentials
		const authPath = join(agentDir, "mcp-auth.json");
		await writeFile(
			authPath,
			JSON.stringify({
				"mcp__secure_http|https://secure.example.com/mcp": { tokens: { access_token: "abc" } },
				"mcp__other_srv|https://other.example.com/mcp": { tokens: { access_token: "keep" } },
			}),
		);
		await router.invoke("settings.removeMcpServer", ["secure-http"]);
		const authAfter = JSON.parse(await readFile(authPath, "utf8"));
		expect(authAfter["mcp__secure_http|https://secure.example.com/mcp"]).toBeUndefined();
		expect(authAfter["mcp__other_srv|https://other.example.com/mcp"]).toBeDefined();
	});
});
