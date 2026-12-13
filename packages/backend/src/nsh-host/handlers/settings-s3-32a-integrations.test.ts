import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SettingsManager } from "../../session-engine/sdk";
import { createNshRouter } from "../router";
import type { DroneEvent, NshHostContext } from "../types";
import { detectAcpIntegrations, toggleAcpIntegration } from "./acp-detect";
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
			fullPermission: true,
			fullPermissions: true,
			toolRouting: true,
			available: true,
		},
	]);
	expect((await toggleAcpIntegration(fullCtx, "acp:claude", true, acpOpts)).enabled).toBe(true);

	const router = createNshRouter(fullCtx);
	for (const bad of [
		{ name: "bad;name", transport: "https", url: "https://example.invalid" },
		{ name: "plain", transport: "https", url: "http://example.invalid" },
		{ name: "ssrf-lo", transport: "https", url: "https://127.0.0.1/mcp" },
		{ name: "ssrf-meta", transport: "https", url: "https://169.254.169.254/latest/meta-data" },
		{ name: "ssrf-lan", transport: "https", url: "https://10.0.0.5/mcp" },
		{ name: "ssrf-v6", transport: "https", url: "https://[::1]/mcp" },
		{ name: "ssrf-v4map", transport: "https", url: "https://[::ffff:127.0.0.1]/mcp" },
		{ name: "shell", transport: "stdio", command: "node; rm -rf /" },
		{ name: "flag-cmd", transport: "stdio", command: "--eval" },
		{ name: "bad-env", transport: "stdio", command: "node", env: { LD_PRELOAD: "/tmp/x.so" } },
		{ name: "bad-dyld", transport: "stdio", command: "node", env: { DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" } },
	]) {
		await expect(router.invoke("settings.addMcpServer", [bad])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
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

it("syncs autoCompact & permissionMode (including new sessions), secures WebDAV paths/credentials, and manages mobile link", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, ctx, events } = await makeCtx(onTestFinished);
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

	const fetchSpy = vi.fn(async () => new Response("", { status: 207 }));
	const dav = webdavHandlers(fullCtx, fetchSpy as unknown as typeof fetch);
	await expect(
		dav["settings.saveWebdavCredentials"]?.({
			url: "https://u:p@dav.example.com/dav",
			username: "a",
			password: "pw",
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	await expect(
		dav["settings.saveWebdavCredentials"]?.({
			url: "http://169.254.169.254/latest",
			username: "a",
			password: "pw",
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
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
	await expect(router.invoke("settings.revokeMobileDevice", ["missing"])).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});
