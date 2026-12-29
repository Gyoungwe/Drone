import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpAppSessionDto } from "@gyoungwe/drone-contracts";
import { registerCustomOverride, registerPromptExtension } from "@gyoungwe/drone-harness";
import { afterEach, expect, it, vi } from "vitest";
import { ApprovalService } from "../services/approvals";
import type { ExtensionAPI, ExtensionContext } from "../session-engine/sdk";
import { createMcpAppsHandlers } from "./handlers/mcp-apps";
import { isAllowedMobileRpc } from "./mobile-gateway/policy";
import { createNshRouter } from "./router";
import type { NshHostContext } from "./types";

const tempDirs: string[] = [];
const closers: Array<() => void> = [];

function makeDir(prefix = "drone-mcp-apps-rpc-"): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const fn of closers.splice(0)) fn();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(overrides: Partial<NshHostContext> = {}): NshHostContext {
	const root = makeDir();
	return {
		onClose: (cb) => void closers.push(cb),
		backend: {},
		agentDir: join(root, "agent"),
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
		...overrides,
	};
}

async function computeSystemPrefixDigest(agentDir: string, projectDir: string) {
	const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
	const tools: string[] = [];
	const pi = {
		on: (ev: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
		},
		registerTool: (t: { name: string }) => tools.push(t.name),
		registerCommand: vi.fn(),
		appendEntry: vi.fn(),
		getAllTools: () => tools.map((name) => ({ name, description: name })),
		getActiveTools: () => ["read", "bash"],
		getCommands: () => [],
	} as unknown as ExtensionAPI;

	registerCustomOverride(pi, { agentDir });
	registerPromptExtension(pi, { getSkills: () => ["bio-qc"] });

	const ctx = {
		cwd: projectDir,
		model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
		sessionManager: { getSessionId: () => "sess-mcp-apps-prefix", getBranch: () => [] },
	} as unknown as ExtensionContext;

	const sections: Record<string, string> = {};
	for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
	for (const fn of handlers.get("before_agent_start") ?? []) {
		await fn(
			{
				messageType: "user",
				prompt: "Inspect 3D protein structure",
				systemPrompt: "BASE_SYSTEM_PROMPT",
				systemPromptOptions: { sections },
			},
			ctx,
		);
	}
	return createHash("sha256")
		.update(JSON.stringify({ sections, activeTools: pi.getActiveTools() }), "utf8")
		.digest("hex");
}

it("blocks mcpApps.open in Safe Mode without touching MCP resource reader", async () => {
	const readResource = vi.fn();
	const handlers = createMcpAppsHandlers(makeCtx({ safeMode: true, safeModeReason: "cli_flag" }), {
		readResource,
	});
	await expect(
		handlers["mcpApps.open"]?.({ serverName: "mol", resourceUri: "ui://mol/view" }),
	).rejects.toMatchObject({ code: "SAFE_MODE_ACTIVE" });
	expect(readResource).not.toHaveBeenCalled();

	vi.stubEnv("DRONE_SAFE_MODE", "1");
	const envHandlers = createMcpAppsHandlers(makeCtx(), { readResource });
	await expect(
		envHandlers["mcpApps.open"]?.({ serverName: "mol", resourceUri: "ui://mol/view" }),
	).rejects.toMatchObject({ code: "SAFE_MODE_ACTIVE" });
	expect(readResource).not.toHaveBeenCalled();
});

it("enforces strict params and redacts absolute filesystem paths in mcpApps.* errors", async () => {
	const readResource = vi.fn(async () => {
		throw new Error("ENOENT: /Users/alice/private/secret.html not found");
	});
	const handlers = createMcpAppsHandlers(makeCtx(), { readResource });
	await expect(
		handlers["mcpApps.open"]?.({ serverName: "mol", resourceUri: "ui://mol/v", evil: 1 }),
	).rejects.toMatchObject({ code: "INVALID_PARAMS" });
	await expect(
		handlers["mcpApps.open"]?.(
			JSON.parse('{"serverName":"mol","resourceUri":"ui://mol/v","__proto__":{"a":1}}'),
		),
	).rejects.toMatchObject({ code: "INVALID_PARAMS" });
	await expect(
		handlers["mcpApps.open"]?.({ serverName: "mol", resourceUri: "ui://mol/boom" }),
	).rejects.toThrow(/<path>/u);
	await expect(
		handlers["mcpApps.open"]?.({ serverName: "mol", resourceUri: "ui://mol/boom" }),
	).rejects.not.toThrow(/alice/u);
});

it("wires ApprovalService PermissionGate (explicit+sessionOnly), domain approval, and close", async () => {
	const approvals = new ApprovalService();
	const callServerTool = vi.fn(async (_s: string, tool: string) => ({ ok: true, tool }));
	const handlers = createMcpAppsHandlers(makeCtx({ backend: { approvals } }), {
		readResource: async () => ({
			contents: [
				{
					mimeType: "text/html;profile=mcp-app",
					text: "<!doctype html><html><head></head><body><h1>MolView</h1></body></html>",
					_meta: { ui: { csp: { connectDomains: ["https://api.rcsb.org"] } } },
				},
			],
		}),
		listServerTools: () => [
			{ name: "fetch_entry", readOnlyHint: true },
			{ name: "write_pdb", readOnlyHint: false },
		],
		callServerTool,
	});

	const opened = (await handlers["mcpApps.open"]?.({
		serverName: "mol",
		resourceUri: "ui://mol/view",
		themeMode: "warm",
	})) as McpAppSessionDto;
	expect(opened.panelKey).toBe(`sidecar:${opened.instanceId}`);
	expect(opened.approvedDomains).toEqual([]);
	expect(opened.pendingApprovalDomains).toEqual(["https://api.rcsb.org"]);

	const failClosed = (await handlers["mcpApps.callBridge"]?.({
		instanceId: opened.instanceId,
		origin: opened.origin,
		bridgeToken: opened.bridgeToken ?? "",
		message: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_pdb" } },
	})) as { error?: { code: number } };
	expect(failClosed.error?.code).toBe(-32003);
	expect(callServerTool).not.toHaveBeenCalled();

	const seen: Array<{ explicit?: boolean; sessionOnly?: boolean }> = [];
	const unsub = approvals.onRequest((req) => {
		seen.push({ explicit: req.explicit, sessionOnly: req.sessionOnly });
		approvals.respond(req.id, "allow");
	});
	const approvedRes = (await handlers["mcpApps.callBridge"]?.({
		instanceId: opened.instanceId,
		origin: opened.origin,
		bridgeToken: opened.bridgeToken ?? "",
		message: {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "write_pdb", arguments: { id: "1CRN" } },
		},
	})) as { result?: unknown };
	unsub();
	expect(seen).toEqual([{ explicit: true, sessionOnly: true }]);
	expect(approvedRes.result).toEqual({ ok: true, tool: "write_pdb" });

	const domRes = (await handlers["mcpApps.approveDomains"]?.({
		instanceId: opened.instanceId,
		domains: ["https://api.rcsb.org"],
	})) as { approvedDomains: string[]; cspHeader: string };
	expect(domRes.approvedDomains).toEqual(["https://api.rcsb.org"]);
	expect(domRes.cspHeader).toContain("connect-src https://api.rcsb.org");
	expect(await handlers["mcpApps.close"]?.({ instanceId: opened.instanceId })).toEqual({
		ok: true,
		instanceId: opened.instanceId,
		closed: true,
	});
});

it("registers all 4 mcpApps.* routes on NshRouter and maintains 0 Prompt Cache top-prefix drift", async () => {
	const ctx = makeCtx();
	const router = createNshRouter(ctx);
	for (const method of ["mcpApps.open", "mcpApps.approveDomains", "mcpApps.callBridge", "mcpApps.close"]) {
		expect(router.listMethods()).toContain(method);
	}
	const beforeDigest = await computeSystemPrefixDigest(ctx.agentDir, ctx.defaultCwd);
	const readResource = vi.fn(async () => ({
		contents: [
			{ mimeType: "text/html;profile=mcp-app", text: "<!doctype html><html><body>lazy</body></html>" },
		],
	}));
	const handlers = createMcpAppsHandlers(ctx, { readResource });
	expect(readResource).not.toHaveBeenCalled();

	const opened = (await handlers["mcpApps.open"]?.({
		serverName: "umap",
		resourceUri: "ui://umap/scatter",
	})) as McpAppSessionDto;
	expect(readResource).toHaveBeenCalledTimes(1);
	expect(await computeSystemPrefixDigest(ctx.agentDir, ctx.defaultCwd)).toBe(beforeDigest);
	await handlers["mcpApps.close"]?.({ instanceId: opened.instanceId });
	expect(await computeSystemPrefixDigest(ctx.agentDir, ctx.defaultCwd)).toBe(beforeDigest);
});

it("blocks mcpApps.callBridge/approveDomains in Safe Mode, fails closed on PermissionGate timeout, and denies mobile RPC", async () => {
	const approvals = new ApprovalService();
	const callServerTool = vi.fn(async () => ({ ok: true }));
	const ctx = makeCtx({ backend: { approvals } });
	const handlers = createMcpAppsHandlers(ctx, {
		confirmTimeoutMs: 30,
		readResource: async () => ({
			contents: [
				{
					mimeType: "text/html;profile=mcp-app",
					text: "<!doctype html><html><body>ok</body></html>",
					_meta: { ui: { csp: { connectDomains: ["https://api.rcsb.org"] } } },
				},
			],
		}),
		listServerTools: () => [{ name: "write_pdb", readOnlyHint: false }],
		callServerTool,
	});
	const opened = (await handlers["mcpApps.open"]?.({
		serverName: "mol",
		resourceUri: "ui://mol/view",
	})) as McpAppSessionDto;

	// Pending confirmation with no user response times out and fails closed with zero execution.
	const seenIds = new Set<string>();
	const unsub = approvals.onRequest((req) => {
		seenIds.add(req.id);
	});
	const [r1, r2] = (await Promise.all([
		handlers["mcpApps.callBridge"]?.({
			instanceId: opened.instanceId,
			origin: opened.origin,
			bridgeToken: opened.bridgeToken ?? "",
			message: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_pdb" } },
		}),
		handlers["mcpApps.callBridge"]?.({
			instanceId: opened.instanceId,
			origin: opened.origin,
			bridgeToken: opened.bridgeToken ?? "",
			message: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_pdb" } },
		}),
	])) as Array<{ error?: { code: number } }>;
	unsub();
	expect(r1?.error?.code).toBe(-32003);
	expect(r2?.error?.code).toBe(-32003);
	expect(seenIds.size).toBe(2);
	expect(callServerTool).not.toHaveBeenCalled();

	// Dynamic Safe Mode blocks callBridge & approveDomains while close still tears down cleanly.
	vi.stubEnv("DRONE_SAFE_MODE", "1");
	await expect(
		handlers["mcpApps.callBridge"]?.({
			instanceId: opened.instanceId,
			origin: opened.origin,
			bridgeToken: opened.bridgeToken ?? "",
			message: { jsonrpc: "2.0", id: 3, method: "ping" },
		}),
	).rejects.toMatchObject({ code: "SAFE_MODE_ACTIVE" });
	await expect(
		handlers["mcpApps.approveDomains"]?.({
			instanceId: opened.instanceId,
			domains: ["https://api.rcsb.org"],
		}),
	).rejects.toMatchObject({ code: "SAFE_MODE_ACTIVE" });
	expect(await handlers["mcpApps.close"]?.({ instanceId: opened.instanceId })).toEqual({
		ok: true,
		instanceId: opened.instanceId,
		closed: true,
	});

	// Mobile gateway rejects all mcpApps.* RPCs in both readonly and collaborate modes.
	for (const method of ["mcpApps.open", "mcpApps.approveDomains", "mcpApps.callBridge", "mcpApps.close"]) {
		expect(isAllowedMobileRpc("readonly", method)).toBe(false);
		expect(isAllowedMobileRpc("collaborate", method)).toBe(false);
	}
});

it("enforces MAX_MCP_APP_SESSIONS synchronously across concurrent async mcpApps.open calls", async () => {
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const handlers = createMcpAppsHandlers(makeCtx(), {
		readResource: async () => {
			await gate;
			return {
				contents: [
					{ mimeType: "text/html;profile=mcp-app", text: "<!doctype html><html><body>ok</body></html>" },
				],
			};
		},
	});
	const pending = Array.from({ length: 20 }, (_, i) =>
		handlers["mcpApps.open"]?.({ serverName: "mol", resourceUri: `ui://mol/v${i}` }),
	);
	release();
	const results = await Promise.allSettled(pending);
	const fulfilled = results.filter((r) => r.status === "fulfilled");
	const rejected = results.filter((r) => r.status === "rejected");
	expect(fulfilled).toHaveLength(16);
	expect(rejected).toHaveLength(4);
	for (const r of rejected) {
		expect(r.reason).toMatchObject({ code: "INVALID_STATE" });
	}
});
