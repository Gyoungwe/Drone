import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SettingsManager } from "../../session-engine/sdk";
import { createNshRouter } from "../router";
import type { DroneEvent, NshHostContext } from "../types";
import { detectAcpIntegrations } from "./acp-detect";
import { isBlockedMcpHost } from "./settings-guards";
import { webdavHandlers } from "./webdav-handler";

type Backend = NshHostContext["backend"];

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-s3-32a-int-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: (ev) => events.push(ev),
	};
	return { agentDir, cwd, events, ctx };
}

it("detects local ACP CLIs with real versions and manages structured HTTPS/stdio MCP servers", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const reloadMcpSessions = vi.fn(async () => undefined);
	const fullCtx: NshHostContext = {
		...ctx,
		backend: { sessions: { reloadMcpSessions } as unknown as NonNullable<Backend["sessions"]> },
	};
	const acpOpts = {
		findBinary: (spec: { id: string }) => (spec.id === "claude" ? "/usr/local/bin/claude" : null),
		execFile: vi.fn(async () => ({ stdout: "claude-code 2.3.4\n", stderr: "" })),
	};
	expect(await detectAcpIntegrations(fullCtx, acpOpts)).toMatchObject([
		{
			id: "acp:claude",
			kind: "acp",
			version: "2.3.4",
			enabled: false,
			readOnly: true,
			mode: "detected-only",
			available: true,
		},
	]);
	const [acp] = await detectAcpIntegrations(fullCtx, acpOpts);
	expect(acp).not.toHaveProperty("fullPermission");
	expect(acp).not.toHaveProperty("routeCapabilities");
	expect(acp?.detail).toContain("仅探测到本机 CLI");

	const router = createNshRouter(fullCtx);
	await expect(router.invoke("settings.toggleIntegration", ["acp:claude", true])).rejects.toMatchObject({
		code: "UNSUPPORTED",
	});
	expect(
		await router.invoke("settings.addMcpServer", [
			{
				name: "local-tool",
				transport: "stdio",
				command: "node",
				args: ["server.mjs"],
				env: { NODE_ENV: "production" },
			},
		]),
	).toMatchObject({
		id: "local-tool",
		kind: "mcp",
		transport: "stdio",
		command: "node",
		args: ["server.mjs"],
		enabled: true,
	});
	expect(
		await router.invoke("settings.updateMcpServer", [
			"local-tool",
			{ exposure: "codemode", enabled: false, args: ["server.mjs", "--quiet"] },
		]),
	).toMatchObject({
		id: "local-tool",
		enabled: false,
		detail: "stdio · codemode",
		args: ["server.mjs", "--quiet"],
	});
	await expect(
		router.invoke("settings.updateMcpServer", ["local-tool", { transport: "ws" }]),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	expect(reloadMcpSessions).toHaveBeenCalledTimes(2);
});

it("blocks MCP SSRF bypasses and stdio command/env injection vectors", async ({ onTestFinished }) => {
	const { ctx } = await makeCtx(onTestFinished);
	const router = createNshRouter(ctx);
	for (const bad of [
		{ name: "bad;name", transport: "https", url: "https://example.invalid" },
		{ name: "plain", transport: "https", url: "http://example.invalid" },
		{ name: "cred-url", transport: "https", url: "https://user:pass@evil.test/mcp" },
		{ name: "ssrf-zero", transport: "https", url: "https://0.0.0.0/mcp" },
		{ name: "ssrf-dec", transport: "https", url: "https://2130706433/mcp" },
		{ name: "ssrf-hex", transport: "https", url: "https://0x7f000001/mcp" },
		{ name: "ssrf-oct", transport: "https", url: "https://0177.0.0.1/mcp" },
		{ name: "ssrf-dot", transport: "https", url: "https://localhost./mcp" },
		{ name: "ssrf-meta", transport: "https", url: "https://169.254.169.254/latest/meta-data" },
		{ name: "ssrf-gmeta", transport: "https", url: "https://metadata.google.internal/computeMetadata/v1/" },
		{ name: "ssrf-lan", transport: "https", url: "https://10.0.0.5/mcp" },
		{ name: "ssrf-v6z", transport: "https", url: "https://[::]/mcp" },
		{ name: "ssrf-v4map", transport: "https", url: "https://[::ffff:127.0.0.1]/mcp" },
		{ name: "ssrf-v6exp", transport: "https", url: "https://[0:0:0:0:0:ffff:7f00:1]/mcp" },
		{ name: "ssrf-nat64", transport: "https", url: "https://[64:ff9b::127.0.0.1]/mcp" },
		{ name: "shell", transport: "stdio", command: "node; rm -rf /" },
		{ name: "trav-cmd", transport: "stdio", command: "../evil/bin" },
		{ name: "nul-cmd", transport: "stdio", command: "node\0evil" },
		{ name: "nul-arg", transport: "stdio", command: "node", args: ["ok", "bad\0arg"] },
		{ name: "flag-cmd", transport: "stdio", command: "--eval" },
		{ name: "bad-env", transport: "stdio", command: "node", env: { ld_preload: "/tmp/x.so" } },
		{ name: "bad-node", transport: "stdio", command: "node", env: { Node_Options: "--require /tmp/x.js" } },
		{ name: "bad-ifs", transport: "stdio", command: "node", env: { IFS: "/" } },
		{ name: "bad-perl", transport: "stdio", command: "node", env: { PERL5OPT: "-Mfoo" } },
		{ name: "bad-ruby", transport: "stdio", command: "node", env: { RUBYOPT: "-rfoo" } },
		{ name: "bad-elec", transport: "stdio", command: "node", env: { ELECTRON_RUN_AS_NODE: "1" } },
		{ name: "bad-dyld", transport: "stdio", command: "node", env: { DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" } },
	]) {
		await expect(router.invoke("settings.addMcpServer", [bad])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	// External catalog installs keep allowLoopback: false and must still block canonical loopback URLs.
	for (const loopbackUrl of ["https://127.0.0.1/mcp", "http://127.0.0.1/mcp", "https://[::1]/mcp"]) {
		await expect(
			router.invoke("settings.installCatalogConnector", [
				{ id: "ext-lo", name: "ext-lo", transport: "streamable-http", url: loopbackUrl },
			]),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
	}
	for (const rawHost of [
		"127.0.0.1",
		"[::1]",
		"2130706433",
		"0x7f000001",
		"0177.0.0.1",
		"[0:0:0:0:0:ffff:7f00:1]",
		"[::ffff:0:127.0.0.1]",
		"[64:ff9b::127.0.0.1]",
		"localhost..",
	]) {
		expect(isBlockedMcpHost(rawHost)).toBe(true);
	}
});

it("syncs autoCompact & permissionMode (including new sessions), secures WebDAV paths/credentials, and manages mobile link", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, ctx } = await makeCtx(onTestFinished);
	const setMode = vi.fn();
	const fullCtx: NshHostContext = {
		...ctx,
		backend: {
			sessions: {
				listActiveSessionRuntime: () => [{ sessionId: "sess-1", streaming: false }],
				createSession: vi.fn(async () => ({
					sessionId: "sess-new",
					cwd,
					createdAt: 1,
					modifiedAt: 1,
					messageCount: 0,
				})),
			} as unknown as NonNullable<Backend["sessions"]>,
			sessionPermissions: { setMode } as unknown as NonNullable<Backend["sessionPermissions"]>,
		},
	};
	const router = createNshRouter(fullCtx);
	await router.invoke("settings.patch", [{ autoCompact: false, permissionMode: "full" }]);
	expect(SettingsManager.create(cwd, agentDir).getCompactionEnabled()).toBe(false);
	expect(setMode).toHaveBeenCalledWith("sess-1", "fullAccess");
	await router.invoke("sessions.create", [{ cwd }]);
	expect(setMode).toHaveBeenCalledWith("sess-new", "fullAccess");
	expect(await router.invoke("settings.get", [])).toMatchObject({
		autoCompact: false,
		permissionMode: "full",
	});
	await expect(router.invoke("settings.patch", [{ webdavUrl: "javascript:alert(1)" }])).rejects.toMatchObject(
		{ code: "INVALID_ARGS" },
	);
});

it("secures WebDAV paths, blocks metadata SSRF, avoids redirect/secret leaks", async ({ onTestFinished }) => {
	const { agentDir, ctx } = await makeCtx(onTestFinished);
	const fetchSpy = vi.fn(async () => new Response("", { status: 207 }));
	const dav = webdavHandlers(ctx, fetchSpy as unknown as typeof fetch);
	for (const badDavUrl of [
		"https://u:p@dav.example.com/dav",
		"http://169.254.169.254/latest",
		"https://[::]/dav",
		"https://[::ffff:169.254.169.254]/latest",
		"https://[fd00:ec2::254]/latest",
		"https://metadata.google.internal/dav",
		"https://100.100.100.200/latest",
		"file:///etc/passwd",
	]) {
		await expect(
			dav["settings.saveWebdavCredentials"]?.({ url: badDavUrl, username: "a", password: "pw" }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
	}
	const saved = await dav["settings.saveWebdavCredentials"]?.({
		url: "https://dav.example.com/research/drone-kb",
		username: "alice",
		password: "secret-pw",
		enabled: true,
	});
	expect(saved).toEqual({
		ok: true,
		url: "https://dav.example.com/research/drone-kb",
		username: "alice",
		passwordSet: true,
		enabled: true,
	});
	expect(JSON.stringify(saved)).not.toContain("secret-pw");
	expect(await readFile(join(agentDir, "drone", "nsh", "settings.json"), "utf8")).not.toContain("secret-pw");
	expect(await dav["settings.testWebdav"]?.()).toMatchObject({ ok: true, status: 207 });
	expect(fetchSpy).toHaveBeenCalledWith(
		"https://dav.example.com/research/drone-kb",
		expect.objectContaining({ method: "PROPFIND", redirect: "manual" }),
	);
	expect(await dav["settings.syncWebdavNow"]?.()).toMatchObject({
		ok: true,
		message: expect.stringContaining("https://dav.example.com/research/drone-kb"),
	});
	fetchSpy.mockResolvedValueOnce(
		new Response("", { status: 302, headers: { location: "https://evil.test" } }),
	);
	expect(await dav["settings.testWebdav"]?.()).toMatchObject({ ok: false, status: 302 });
	fetchSpy.mockRejectedValueOnce(new Error("connect failed: secret-pw Basic YWxpY2U6c2VjcmV0LXB3"));
	const errRes = (await dav["settings.testWebdav"]?.()) as { ok: boolean; message: string };
	expect(errRes.ok).toBe(false);
	expect(errRes.message).not.toContain("secret-pw");
	expect(errRes.message).not.toContain("YWxpY2U6");
});

it("manages mobile link pairing lifecycle, clears code on disable, and guards rotation when disabled", async ({
	onTestFinished,
}) => {
	const { ctx, events } = await makeCtx(onTestFinished);
	const router = createNshRouter(ctx);

	expect(await router.invoke("settings.mobileLinkStatus", [])).toMatchObject({
		enabled: false,
		connectedDevices: 0,
		accessMode: "readonly",
	});
	await expect(router.invoke("settings.rotateMobilePairing", [])).rejects.toMatchObject({
		code: "INVALID_STATE",
	});
	const enabled = (await router.invoke("settings.setMobileLinkPrefs", [
		{ enabled: true, accessMode: "collaborate" },
	])) as { pairingCode?: string; pairingUrl?: string };
	expect(enabled.pairingCode).toMatch(/^\d{6}$/);
	expect(enabled.pairingUrl).toContain(enabled.pairingCode);
	expect(events).toContainEqual({ type: "access_mode", mode: "collaborate" });
	expect(
		((await router.invoke("settings.rotateMobilePairing", [])) as { pairingCode?: string }).pairingCode,
	).toMatch(/^\d{6}$/);
	const disabled = (await router.invoke("settings.setMobileLinkPrefs", [{ enabled: false }])) as {
		enabled: boolean;
		pairingCode?: string;
		pairingUrl?: string;
	};
	expect(disabled.enabled).toBe(false);
	expect(disabled.pairingCode).toBeUndefined();
	expect(disabled.pairingUrl).toBeUndefined();
	for (const badId of ["../evil", "__proto__", "dev\0x", "a".repeat(200)]) {
		await expect(router.invoke("settings.revokeMobileDevice", [badId])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	await expect(router.invoke("settings.revokeMobileDevice", ["missing"])).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});
