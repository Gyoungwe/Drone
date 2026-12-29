import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	extractMcpAppResourceMeta,
	isValidMcpAppHtmlMime,
	MAX_MCP_APP_HTML_BYTES,
	readLazyMcpAppResource,
	validateMcpAppResourceUri,
} from "../mcp/mcp-lazy-resources";
import { McpAppBridgeSession, renderMcpAppHtml } from "./mcp-app-bridge";
import { buildMcpAppCspHeader, evaluateMcpAppCspPolicy, validateMcpAppExternalOrigin } from "./mcp-app-csp";
import { buildSidecarThemeTokens } from "./preload-bridge";

const openSessions: McpAppBridgeSession[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	for (const s of openSessions.splice(0)) await s.stop();
	for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sendHttp(
	port: number,
	opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
				res.on("end", () =>
					resolve({
						statusCode: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		req.on("error", reject);
		if (opts.body) req.write(opts.body);
		req.end();
	});
}

async function openAndFetchRoot(session: McpAppBridgeSession) {
	const started = await session.start();
	openSessions.push(session);
	const port = session.proxy.port;
	const host = `127.0.0.1:${port}`;
	const auth = await sendHttp(port, {
		method: "POST",
		path: "/api/session",
		headers: {
			Host: host,
			Origin: started.origin,
			"Sec-Fetch-Site": "same-origin",
			"Content-Type": "application/json",
			"X-Drone-CSRF": started.csrfToken ?? "",
			"X-Drone-Instance": started.instanceId,
		},
		body: JSON.stringify({ ticket: started.bootstrapTicket, csrfToken: started.csrfToken }),
	});
	const cookie = String(auth.headers["set-cookie"] ?? "").split(";")[0] ?? "";
	const rootRes = await sendHttp(port, { path: "/", headers: { Host: host, Cookie: cookie } });
	return { started, rootRes };
}

it("T5-1: emits exact default zero-egress CSP and strips external scripts/preconnect/@import", async () => {
	const nonce = "nonce1234abcd";
	const expectedDefault =
		"default-src 'none'; script-src 'self' 'nonce-nonce1234abcd'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; font-src 'self'; media-src 'self'; worker-src 'self'; frame-src 'none'; child-src 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'";
	expect(buildMcpAppCspHeader({ nonce })).toBe(expectedDefault);

	const dirtyHtml = `<!doctype html><html><head>
		<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
		<link rel="stylesheet" href="https://evil.example/a.css">
		<script src="https://evil.example/a.js"></script>
		<style>@import url("https://evil.example/b.css"); body { background: url("https://evil.example/bg.png"); }</style>
	</head><body><h1>Mol3D</h1><script>window.__ok = 1;</script></body></html>`;
	const rendered = renderMcpAppHtml(dirtyHtml, { nonce, theme: buildSidecarThemeTokens("warm-alabaster") });
	expect(rendered.strippedTagCount).toBeGreaterThanOrEqual(4);
	expect(rendered.html).not.toContain("evil.example");
	expect(rendered.html).not.toContain("fonts.gstatic.com");
	expect(rendered.html).toContain(`<script nonce="${nonce}">window.__ok = 1;</script>`);
	expect(rendered.html).toContain("--canvas-bg:#FAF8F3");

	const session = new McpAppBridgeSession({
		serverName: "mol-viewer",
		resourceUri: "ui://mol-viewer/structure",
		rawHtml: dirtyHtml,
		allowedTools: [],
		callServerTool: async () => ({}),
	});
	const { rootRes } = await openAndFetchRoot(session);
	expect(rootRes.statusCode).toBe(200);
	expect(String(rootRes.headers["content-security-policy"])).toContain("connect-src 'none'");
	expect(rootRes.headers["x-frame-options"]).toBe("DENY");
	expect(rootRes.body).not.toContain("evil.example");
});

it("T5-1b: fails closed on unsafe-eval or unterminated external script tag", () => {
	const theme = buildSidecarThemeTokens("soft-light-glass");
	expect(() =>
		renderMcpAppHtml(`<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-eval'">`, {
			nonce: "nonce1234abcd",
			theme,
		}),
	).toThrow(/SECURITY_ERROR|asset policy/iu);
	expect(() =>
		renderMcpAppHtml(`<script src="https://evil.example/x.js">`, { nonce: "nonce1234abcd", theme }),
	).toThrow(/Un-nonced script/iu);
});

it("T5-2: rejects wildcards, SSRF/loopback/metadata IPs, non-https, credentials, and paths", () => {
	const badDomains = [
		"*",
		"https://*.example.org",
		"http://api.example.org",
		"javascript:alert(1)",
		"data:text/javascript,alert(1)",
		"file:///etc/passwd",
		"https://169.254.169.254",
		"https://127.0.0.1",
		"https://10.0.0.1",
		"https://192.168.1.5",
		"https://172.16.0.1",
		"https://[::1]",
		"https://localhost",
		"https://sub.localhost",
		"https://metadata.google.internal",
		"https://intranet",
		"https://user:pass@api.example.org",
		"https://api.example.org/secret",
	];
	for (const domain of badDomains) {
		expect(validateMcpAppExternalOrigin(domain).ok, `must reject ${domain}`).toBe(false);
	}
	const evaluated = evaluateMcpAppCspPolicy({
		declared: {
			connectDomains: badDomains,
			frameDomains: ["https://frame.example.org"],
			baseUriDomains: ["https://base.example.org"],
		},
		userApprovedDomains: badDomains,
	});
	expect(evaluated.approvedConnectDomains).toEqual([]);
	expect(evaluated.pendingApprovalDomains).toEqual([]);
	expect(evaluated.rejectedDomains.length).toBe(badDomains.length + 2);
	expect(buildMcpAppCspHeader({ nonce: "nonce1234abcd", policy: evaluated })).toContain("connect-src 'none'");
});

it("T5-3: keeps valid declared domains pending until user approves intersection, and denies in offlineMode", async () => {
	const session = new McpAppBridgeSession({
		serverName: "bio-api",
		resourceUri: "ui://bio-api/panel",
		rawHtml: "<!doctype html><html><head></head><body>ok</body></html>",
		declaredCsp: {
			connectDomains: ["https://api.example.org", "https://blocked-by-host.example.org"],
			resourceDomains: ["https://img.example.org"],
		},
		hostAllowedDomains: ["https://api.example.org", "https://img.example.org"],
		allowedTools: [],
		callServerTool: async () => ({}),
	});
	const { rootRes } = await openAndFetchRoot(session);
	expect(String(rootRes.headers["content-security-policy"])).toContain("connect-src 'none'");
	expect(session.evaluateCsp().pendingApprovalDomains).toEqual([
		"https://api.example.org",
		"https://img.example.org",
	]);

	const approved = session.approveDomains([
		"https://api.example.org",
		"https://blocked-by-host.example.org",
		"https://169.254.169.254",
	]);
	expect(approved.approvedConnectDomains).toEqual(["https://api.example.org"]);
	expect(approved.cspHeader).toContain("connect-src https://api.example.org");
	expect(approved.cspHeader).not.toContain("blocked-by-host");

	const offline = evaluateMcpAppCspPolicy({
		declared: { connectDomains: ["https://api.example.org"] },
		userApprovedDomains: ["https://api.example.org"],
		offlineMode: true,
	});
	expect(offline.offlineBlocked).toBe(true);
	expect(offline.approvedConnectDomains).toEqual([]);
	expect(buildMcpAppCspHeader({ nonce: "nonce1234abcd", policy: offline })).toContain("connect-src 'none'");
});

it("T5-4: blocks cross-server and host tools, enforces PermissionGate on writes with zero execution on deny", async () => {
	const callServerTool = vi.fn(async (_srv: string, tool: string) => ({ executed: tool }));
	const confirmToolCall = vi.fn(async () => false);
	const session = new McpAppBridgeSession({
		serverName: "chem-mcp",
		resourceUri: "ui://chem-mcp/mol",
		rawHtml: "<!doctype html><html><body>ok</body></html>",
		allowedTools: [
			{ name: "fetch_pdb", readOnlyHint: true },
			{ name: "save_docking", readOnlyHint: false },
			{ name: "unlabeled_tool" },
			{ name: "bash", readOnlyHint: true },
		],
		callServerTool,
		confirmToolCall,
	});
	const started = await session.start();
	openSessions.push(session);
	const callRpc = (method: string, params?: Record<string, unknown>) =>
		session.handleJsonRpc({
			origin: started.origin,
			bridgeToken: started.bridgeToken ?? "",
			message: { jsonrpc: "2.0", id: 1, method, params },
		});

	for (const params of [
		{ name: "fetch_pdb", server: "other-mcp" },
		{ name: "other_mcp__read_file" },
		{ name: "bash", arguments: { command: "id" } },
		{ name: "write", arguments: { path: "/tmp/x" } },
		{ name: "credential_grant" },
	]) {
		expect((await callRpc("tools/call", params)).error?.code).toBe(-32003);
	}
	expect(callServerTool).not.toHaveBeenCalled();

	expect((await callRpc("tools/call", { name: "save_docking" })).error?.code).toBe(-32003);
	expect((await callRpc("tools/call", { name: "unlabeled_tool" })).error?.code).toBe(-32003);
	expect(confirmToolCall).toHaveBeenCalledTimes(2);
	expect(callServerTool).not.toHaveBeenCalled();

	confirmToolCall.mockResolvedValueOnce(true);
	expect((await callRpc("tools/call", { name: "save_docking" })).result).toEqual({
		executed: "save_docking",
	});
	expect((await callRpc("tools/call", { name: "fetch_pdb" })).result).toEqual({ executed: "fetch_pdb" });
	expect(callServerTool).toHaveBeenCalledTimes(2);
});

it("T5-5a: rejects malformed/non-ui URIs, bad MIME, >2MiB payloads, and slow timeouts", async () => {
	const badUris = [
		"",
		"file:///etc/passwd",
		"http://example.org/view",
		"https://example.org/view",
		"javascript:alert(1)",
		"ui://srv/../etc/passwd",
		"ui://srv/%2e%2e/secret",
		"ui://srv/a\0b",
		`ui://srv/${"a".repeat(600)}`,
	];
	for (const badUri of badUris) expect(() => validateMcpAppResourceUri(badUri), `reject ${badUri}`).toThrow();
	expect(validateMcpAppResourceUri("ui://bio-server/viewer/index.html?v=1")).toBe(
		"ui://bio-server/viewer/index.html?v=1",
	);
	expect(
		extractMcpAppResourceMeta({
			_meta: {
				ui: { resourceUri: "ui://bio-server/view", csp: { connectDomains: ["https://api.example.org"] } },
			},
		}),
	).toEqual({ resourceUri: "ui://bio-server/view", csp: { connectDomains: ["https://api.example.org"] } });
	expect(isValidMcpAppHtmlMime("text/html;profile=mcp-app")).toBe(true);
	expect(isValidMcpAppHtmlMime("application/javascript")).toBe(false);

	await expect(
		readLazyMcpAppResource({
			serverName: "bio",
			resourceUri: "ui://bio/big",
			reader: async () => ({
				contents: [{ mimeType: "text/html;profile=mcp-app", text: "x".repeat(MAX_MCP_APP_HTML_BYTES + 1) }],
			}),
		}),
	).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

	await expect(
		readLazyMcpAppResource({
			serverName: "bio",
			resourceUri: "ui://bio/bad-mime",
			reader: async () => ({ contents: [{ mimeType: "application/javascript", text: "alert(1)" }] }),
		}),
	).rejects.toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });

	await expect(
		readLazyMcpAppResource({
			serverName: "bio",
			resourceUri: "ui://bio/slow",
			timeoutMs: 25,
			reader: (_s, _u, sig) =>
				new Promise((_r, rej) => sig?.addEventListener("abort", () => rej(new Error("aborted")))),
		}),
	).rejects.toMatchObject({ code: "TIMEOUT" });
});

it("T5-5b: rejects bad token/origin & unsafe ui/open-link, supports valid SEP-1865 lifecycle", async () => {
	const confirmOpenLink = vi.fn(async () => true);
	const onUiMessage = vi.fn();
	const onModelContextUpdate = vi.fn();
	const session = new McpAppBridgeSession({
		serverName: "igv-mcp",
		resourceUri: "ui://igv-mcp/tracks",
		rawHtml: "<!doctype html><html><body>tracks</body></html>",
		allowedTools: [],
		callServerTool: async () => ({}),
		confirmOpenLink,
		onUiMessage,
		onModelContextUpdate,
	});
	const started = await session.start();
	openSessions.push(session);
	const call = (
		id: number,
		method: string,
		params?: Record<string, unknown>,
		override?: { origin?: string; token?: string },
	) =>
		session.handleJsonRpc({
			origin: override?.origin ?? started.origin,
			bridgeToken: override?.token ?? started.bridgeToken ?? "",
			message: { jsonrpc: "2.0", id, method, params },
		});

	expect((await call(1, "ping", undefined, { token: "wrong-token" })).error?.code).toBe(-32001);
	expect((await call(2, "ping", undefined, { origin: "https://evil.example" })).error?.code).toBe(-32001);
	for (const url of [
		"javascript:alert(1)",
		"file:///etc/passwd",
		"data:text/html,hi",
		"http://example.org",
		"https://u:p@example.org",
	]) {
		expect((await call(3, "ui/open-link", { url })).error?.code).toBe(-32003);
	}
	expect(confirmOpenLink).not.toHaveBeenCalled();

	expect((await call(4, "ui/initialize")).result).toMatchObject({ hostInfo: { name: "Drone" } });
	expect((await call(5, "ui/open-link", { url: "https://doi.org/10.1038/s41586" })).result).toEqual({
		opened: true,
		url: "https://doi.org/10.1038/s41586",
	});
	await call(6, "ui/message", { role: "user", content: "Focus TP53" });
	await call(7, "ui/update-model-context", { context: "chr17:7668421-7687490" });
	expect(onUiMessage).toHaveBeenCalledWith({
		instanceId: session.instanceId,
		role: "user",
		text: "Focus TP53",
	});
	expect(onModelContextUpdate).toHaveBeenCalledWith({
		instanceId: session.instanceId,
		context: "chr17:7668421-7687490",
	});

	const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-mcp-app-")));
	tempDirs.push(tmp);
	writeFileSync(join(tmp, "sample.html"), "<html></html>", "utf8");
	try {
		symlinkSync(join(tmp, "sample.html"), join(tmp, "link.html"));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
	}
	expect(realpathSync.native(tmp)).toBe(tmp);
});
