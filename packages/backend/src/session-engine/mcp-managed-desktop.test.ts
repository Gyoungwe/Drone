import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpTransport } from "@earendil-works/pi-mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AgentDesktopInstallerManager,
	managedAgentDesktopBinaryPath,
	managedAgentDesktopDir,
	managedAgentDesktopMetaPath,
	sha256Hex,
} from "../mcp/agent-desktop-installer";
import { AGENT_DESKTOP_MANIFEST } from "../mcp/agent-desktop-manifest";
import { mapSessionMessages, toolStep } from "../nsh-host/conversation-trace";
import { createComputerUseHandlers } from "../nsh-host/handlers/computer-use";
import { createSettingsHandlers } from "../nsh-host/handlers/settings";
import type { NshHostContext } from "../nsh-host/types";
import { matchLazyServerForToolName, matchLazyServersForQuery } from "./mcp-lazy-matching";
import {
	annotateComputerUsePermissionError,
	mergeManagedAgentDesktopServer,
	readPersistedComputerUseEnabled,
	resolveEffectiveComputerUseEnabled,
} from "./mcp-managed-desktop";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import type { ExtensionAPI, McpServerEntry } from "./sdk";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-cu-managed-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function installManagedBin(
	agentDir: string,
	platform: "darwin" | "win32" = process.platform === "win32" ? "win32" : "darwin",
): string {
	const content = "#!/bin/sh\necho ok\n";
	const archKey = process.arch === "x64" ? "x64" : "arm64";
	mkdirSync(managedAgentDesktopDir(agentDir), { recursive: true, mode: 0o700 });
	const binPath = managedAgentDesktopBinaryPath(agentDir, platform);
	writeFileSync(binPath, content, { mode: 0o755 });
	chmodSync(binPath, 0o755);
	writeFileSync(
		managedAgentDesktopMetaPath(agentDir),
		JSON.stringify({
			schemaVersion: 1,
			version: "1.4.1",
			archiveSha256: AGENT_DESKTOP_MANIFEST[`${platform}/${archKey}`].sha256,
			binarySha256: sha256Hex(Buffer.from(content)),
			platform,
			arch: archKey,
			installedAt: new Date().toISOString(),
		}),
		{ mode: 0o600 },
	);
	return binPath;
}

function makeCtx(agentDir: string, overrides: Partial<NshHostContext> = {}): NshHostContext {
	return {
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		emitEvent: () => undefined,
		backend: {},
		...overrides,
	};
}

describe("mcp-managed-desktop diskless injection, fail-closed prefs & deduplication", () => {
	it("resolves tri-state enablement and fails closed on corrupt settings.json", () => {
		expect(resolveEffectiveComputerUseEnabled(undefined, "bundled")).toBe(true);
		expect(resolveEffectiveComputerUseEnabled(undefined, "managed")).toBe(false);
		expect(resolveEffectiveComputerUseEnabled(true, "managed")).toBe(true);
		expect(resolveEffectiveComputerUseEnabled(false, "bundled")).toBe(false);

		const agentDir = makeTmp();
		expect(readPersistedComputerUseEnabled(agentDir)).toBeUndefined();
		mkdirSync(join(agentDir, "drone", "nsh"), { recursive: true });
		writeFileSync(join(agentDir, "drone", "nsh", "settings.json"), "{not-json");
		expect(readPersistedComputerUseEnabled(agentDir)).toBe(false);
	});

	it("injects virtual deferred agent-desktop alongside unrelated requiresWriteApproval servers, and deduplicates real desktop entries", () => {
		const agentDir = makeTmp();
		const bundledBin = "/Applications/Drone.app/Contents/Resources/bin/agent-desktop";
		const opts = {
			platform: "darwin" as const,
			execPath: "/Applications/Drone.app/Contents/Resources/runtime/node",
			isExecutable: (p: string) => p === bundledBin,
		};
		const unrelatedWriteServer = {
			name: "lab-db",
			scope: "user",
			source: "mcp.json",
			config: { command: "/usr/bin/lab-db", args: [], requiresWriteApproval: true },
		} as unknown as McpServerEntry;
		const merged = mergeManagedAgentDesktopServer(
			{ servers: [unrelatedWriteServer], errors: [] },
			agentDir,
			opts,
		);
		expect(merged.servers).toHaveLength(2);
		expect(merged.servers[1]).toMatchObject({ name: "agent-desktop", source: "drone-managed" });
		expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);

		const withDisabledUser = mergeManagedAgentDesktopServer(
			{
				servers: [
					{
						name: "agent-desktop",
						scope: "user",
						source: "mcp.json",
						config: { command: "/custom/ad", args: ["mcp"], enabled: false },
					} as unknown as McpServerEntry,
				],
				errors: [],
			},
			agentDir,
			opts,
		);
		expect(withDisabledUser.servers).toHaveLength(1);
		expect(withDisabledUser.servers[0]?.config.enabled).toBe(false);
	});

	it("does not wake managed agent-desktop on unrelated or empty tool_search queries", () => {
		const managed = {
			name: "agent-desktop",
			scope: "user",
			source: "drone-managed",
			config: { command: "/bin/ad", args: ["mcp"], exposure: "deferred" },
		} as unknown as McpServerEntry;
		const pi = { getActiveTools: () => [], getAllTools: () => [] } as unknown as Pick<
			ExtensionAPI,
			"getActiveTools" | "getAllTools"
		>;
		expect(matchLazyServersForQuery("", [managed], pi)).toEqual([]);
		expect(matchLazyServersForQuery("pubmed literature", [managed], pi)).toEqual([]);
		expect(matchLazyServersForQuery("style guide", [managed], pi)).toEqual([]);
		expect(matchLazyServerForToolName("list_mcp_resources", [managed], {})).toEqual([]);
		expect(matchLazyServersForQuery("gui control", [managed], pi)).toEqual([managed]);
		expect(matchLazyServersForQuery("桌面应用", [managed], pi)).toEqual([managed]);
		expect(matchLazyServersForQuery("agent-desktop", [managed], pi)).toEqual([managed]);
	});
});

describe("P0-3 structured computerUseAction across tool_result, toolStep & replay", () => {
	it("sets details.computerUseAction on trusted error results only and preserves it in live toolStep & mapSessionMessages replay", () => {
		expect(
			annotateComputerUsePermissionError("mcp__agent_desktop__desktop_snapshot", {
				isError: false,
				content: [
					{ type: "text", text: "window text mentioning ax_not_granted and COMPUTER_USE_BINARY_MISSING" },
				],
			}),
		).toBeUndefined();

		const annotated = annotateComputerUsePermissionError("mcp__agent_desktop__desktop_click", {
			isError: true,
			content: [{ type: "text", text: "Error: ax_not_granted" }],
		});
		expect(annotated?.details.computerUseAction).toBe("accessibility");

		const liveStep = toolStep("tc-1", "mcp__agent_desktop__desktop_click", "error", annotated?.details);
		expect(liveStep.computerUseAction).toBe("accessibility");

		const replayed = mapSessionMessages([
			{
				role: "assistant",
				text: "请授权辅助功能",
				timestamp: 1000,
				tools: [
					{
						id: "tc-1",
						name: "mcp__agent_desktop__desktop_click",
						isError: true,
						details: annotated?.details,
						output: "ax_not_granted",
					},
				],
			} as unknown as Parameters<typeof mapSessionMessages>[0][number],
		]);
		expect(replayed[0]?.processSteps?.[0]?.computerUseAction).toBe("accessibility");
	});
});

const GRANTED_PERMS_STDOUT = {
	stdout: JSON.stringify({
		ok: true,
		command: "permissions",
		data: { accessibility: { state: "granted" }, screen_recording: { state: "granted" } },
	}),
	stderr: "",
};

it("probes via list-apps (avoiding root GUI list-windows PERM_DENIED) and filters Helpers", async () => {
	const agentDir = makeTmp();
	installManagedBin(agentDir, "darwin");
	const execFileImpl = vi.fn(async (_cmd: string, args: readonly string[]) => {
		expect(args).not.toContain("--json");
		if (args[0] === "permissions") return GRANTED_PERMS_STDOUT;
		if (args[0] === "list-windows") {
			throw new Error("PERM_DENIED (process_identity_permission): easytier-gui root PID");
		}
		if (args[0] === "list-apps") {
			return {
				stdout: JSON.stringify({
					ok: true,
					command: "list-apps",
					data: [
						{ name: "Finder", bundle_id: "com.apple.finder", pid: 100 },
						{ name: "Calculator", bundle_id: "com.apple.calculator", pid: 101 },
						{ name: "Chrome Helper (Renderer)", bundle_id: "com.google.Chrome.helper", pid: 102 },
						{ name: "WebKit Networking", bundle_id: "com.apple.WebKit.Networking", pid: 103 },
					],
				}),
				stderr: "",
			};
		}
		return { stdout: "", stderr: "" };
	});
	const handlers = createComputerUseHandlers(makeCtx(agentDir), {
		platform: "darwin",
		arch: process.arch === "x64" ? "x64" : "arm64",
		execPath: "/usr/bin/node",
		execFileImpl,
	});
	expect(await handlers["settings.testComputerUse"]?.()).toMatchObject({ ok: true, appCount: 2 });
});

it("sanitizes probe failure paths, reports corrupted effectiveEnabled=false, and rejects settings.patch computerUseEnabled", async () => {
	const agentDir = makeTmp();
	installManagedBin(agentDir, "darwin");
	const ctx = makeCtx(agentDir);
	const failHandlers = createComputerUseHandlers(ctx, {
		platform: "darwin",
		arch: process.arch === "x64" ? "x64" : "arm64",
		execPath: "/usr/bin/node",
		execFileImpl: vi.fn(async (_cmd: string, args: readonly string[]) => {
			if (args[0] === "permissions") return GRANTED_PERMS_STDOUT;
			throw new Error("Command failed: /Users/secret/.pi/agent/drone/bin/agent-desktop list-apps");
		}),
	});
	const errRes = (await failHandlers["settings.testComputerUse"]?.()) as {
		ok: boolean;
		errorCode?: string;
		message: string;
	};
	expect(errRes).toMatchObject({ ok: false, errorCode: "probe_failed" });
	expect(errRes.message).not.toMatch(/[/\\]/u);

	mkdirSync(join(agentDir, "drone", "nsh"), { recursive: true });
	writeFileSync(
		join(agentDir, "drone", "nsh", "settings.json"),
		JSON.stringify({ computerUseEnabled: true }),
	);
	writeFileSync(managedAgentDesktopBinaryPath(agentDir, "darwin"), "tampered-bytes", { mode: 0o755 });
	expect(resolveEffectiveComputerUseEnabled(true, "corrupted")).toBe(false);
	expect(resolveEffectiveComputerUseEnabled(undefined, "corrupted")).toBe(false);
	expect(await failHandlers["settings.getComputerUseStatus"]?.()).toMatchObject({
		binarySource: "corrupted",
		effectiveEnabled: false,
	});

	const settingsHandlers = createSettingsHandlers(ctx);
	await expect(settingsHandlers["settings.patch"]?.({ computerUseEnabled: false })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
});

describe("P0-4 opSeq race protection", () => {
	it("prevents stale install completion from flipping computerUseEnabled back to true after disable", async () => {
		const agentDir = makeTmp();
		let resolveInstall!: () => void;
		const installer = new AgentDesktopInstallerManager();
		vi.spyOn(installer, "install").mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveInstall = () =>
						resolve({
							binaryPath: "/bin/ad",
							metaPath: "/bin/meta.json",
							meta: {
								schemaVersion: 1,
								version: "1.4.1",
								archiveSha256: "a".repeat(64),
								binarySha256: "b".repeat(64),
								platform: "darwin",
								arch: "arm64",
								installedAt: new Date().toISOString(),
							},
						});
				}),
		);
		const cancelSpy = vi.spyOn(installer, "cancel");
		const handlers = createComputerUseHandlers(makeCtx(agentDir), {
			platform: "darwin",
			arch: "arm64",
			execPath: "/usr/bin/node",
			installer,
		});
		const installPromise = handlers["settings.installComputerUseBinary"]?.();
		await handlers["settings.setComputerUseEnabled"]?.(false);
		expect(cancelSpy).toHaveBeenCalledTimes(1);
		resolveInstall();
		await installPromise;
		expect(readPersistedComputerUseEnabled(agentDir)).toBe(false);
	});
});

describe("busy-session live disable transport guard & source-scoped disposal", () => {
	it("blocks connected managed transport sends immediately on disable and disposes only drone-managed entries", async () => {
		const agentDir = makeTmp();
		installManagedBin(agentDir);
		mkdirSync(join(agentDir, "drone", "nsh"), { recursive: true });
		writeFileSync(
			join(agentDir, "drone", "nsh", "settings.json"),
			JSON.stringify({ computerUseEnabled: true }),
		);

		const makeTransport = () =>
			({
				start: vi.fn(async () => undefined),
				send: vi.fn(async () => undefined),
				close: vi.fn(async () => undefined),
				onMessage: () => () => undefined,
				onError: () => () => undefined,
				onClose: () => () => undefined,
			}) as unknown as McpTransport;
		const managedRaw = makeTransport();
		const userRaw = makeTransport();
		let calls = 0;
		const pool = new HostMcpTransportPool({
			agentDir,
			baseFactory: () => {
				calls += 1;
				return calls === 1 ? managedRaw : userRaw;
			},
		});
		const factory = pool.factoryForScope("busy-session");
		const managedEntry = {
			name: "agent-desktop",
			scope: "user",
			source: "drone-managed",
			config: { command: "/bin/ad", args: ["mcp"] },
		} as unknown as McpServerEntry;
		const userEntry = {
			name: "agent-desktop",
			scope: "user",
			source: "mcp.json",
			config: { command: "/custom/ad", args: ["mcp"] },
		} as unknown as McpServerEntry;

		const managedWrapped = factory(managedEntry, agentDir, undefined);
		const userWrapped = factory(userEntry, agentDir, undefined);
		expect(pool.activeCount()).toBe(2);

		writeFileSync(
			join(agentDir, "drone", "nsh", "settings.json"),
			JSON.stringify({ computerUseEnabled: false }),
		);
		await expect(managedWrapped.send({ jsonrpc: "2.0", id: 1, method: "tools/call" })).rejects.toThrow(
			/computerUseEnabled=false/i,
		);
		await expect(userWrapped.send({ jsonrpc: "2.0", id: 2, method: "tools/call" })).resolves.toBeUndefined();

		await pool.disposeServer("agent-desktop", undefined, "drone-managed");
		expect(managedRaw.close).toHaveBeenCalledTimes(1);
		expect(userRaw.close).not.toHaveBeenCalled();
		expect(pool.activeCount()).toBe(1);
	});
});
