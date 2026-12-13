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
		{ id: "acp:claude", kind: "acp", version: "2.3.4", enabled: false, fullPermissions: true },
	]);
	expect((await toggleAcpIntegration(fullCtx, "acp:claude", true, acpOpts)).enabled).toBe(true);

	const router = createNshRouter(fullCtx);
	for (const bad of [
		{ name: "bad;name", transport: "https", url: "https://example.invalid" },
		{ name: "plain", transport: "https", url: "http://example.invalid" },
		{ name: "shell", transport: "stdio", command: "node; rm -rf /" },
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
	expect(reloadMcpSessions).toHaveBeenCalledTimes(2);
});

it("syncs autoCompact & permissionMode, secures WebDAV credentials, and manages mobile link", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, ctx, events } = await makeCtx(onTestFinished);
	const setMode = vi.fn();
	const fullCtx: NshHostContext = {
		...ctx,
		backend: {
			sessions: {
				listActiveSessionRuntime: () => [{ sessionId: "sess-1", streaming: false }],
			} as unknown as NonNullable<Backend["sessions"]>,
			sessionPermissions: { setMode } as unknown as NonNullable<Backend["sessionPermissions"]>,
		},
	};
	const router = createNshRouter(fullCtx);
	await router.invoke("settings.patch", [{ autoCompact: false, permissionMode: "full" }]);
	expect(SettingsManager.create(cwd, agentDir).getCompactionEnabled()).toBe(false);
	expect(setMode).toHaveBeenCalledWith("sess-1", "fullAccess");
	expect(await router.invoke("settings.get", [])).toMatchObject({
		autoCompact: false,
		permissionMode: "full",
	});

	const dav = webdavHandlers(
		fullCtx,
		vi.fn(async () => new Response("", { status: 207 })) as unknown as typeof fetch,
	);
	await expect(
		dav["settings.saveWebdavCredentials"]?.({
			url: "https://u:p@dav.example.com",
			username: "a",
			password: "pw",
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	const saved = await dav["settings.saveWebdavCredentials"]?.({
		url: "https://dav.example.com",
		username: "alice",
		password: "secret-pw",
		enabled: true,
	});
	expect(saved).toEqual({
		ok: true,
		url: "https://dav.example.com",
		username: "alice",
		passwordSet: true,
		enabled: true,
	});
	expect(JSON.stringify(saved)).not.toContain("secret-pw");
	expect(await readFile(join(agentDir, "drone", "nsh", "settings.json"), "utf8")).not.toContain("secret-pw");
	expect(await dav["settings.testWebdav"]?.()).toMatchObject({ ok: true, status: 207 });
	expect(await dav["settings.syncWebdavNow"]?.()).toMatchObject({ ok: true });

	expect(await router.invoke("settings.mobileLinkStatus", [])).toMatchObject({
		enabled: false,
		connectedDevices: 0,
		accessMode: "readonly",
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
	await expect(router.invoke("settings.revokeMobileDevice", ["missing"])).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});
