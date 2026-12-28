import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpTransport } from "@earendil-works/pi-mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	managedAgentDesktopBinaryPath,
	managedAgentDesktopDir,
	managedAgentDesktopMetaPath,
	sha256Hex,
} from "../mcp/agent-desktop-installer";
import { createComputerUseHandlers } from "../nsh-host/handlers/computer-use";
import type { NshHostContext } from "../nsh-host/types";
import {
	annotateComputerUsePermissionError,
	mergeManagedAgentDesktopServer,
	resolveEffectiveComputerUseEnabled,
} from "./mcp-managed-desktop";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import type { McpServerEntry } from "./sdk";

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

function installManagedBin(agentDir: string): string {
	const content = "#!/bin/sh\necho ok\n";
	mkdirSync(managedAgentDesktopDir(agentDir), { recursive: true, mode: 0o700 });
	const binPath = managedAgentDesktopBinaryPath(agentDir, "darwin");
	writeFileSync(binPath, content, { mode: 0o755 });
	chmodSync(binPath, 0o755);
	writeFileSync(
		managedAgentDesktopMetaPath(agentDir),
		JSON.stringify({
			schemaVersion: 1,
			version: "1.4.1",
			archiveSha256: "b".repeat(64),
			binarySha256: sha256Hex(Buffer.from(content)),
			platform: "darwin",
			arch: "arm64",
			installedAt: new Date().toISOString(),
		}),
		{ mode: 0o600 },
	);
	return binPath;
}

describe("mcp-managed-desktop diskless injection & deduplication", () => {
	it("resolves tri-state effective enablement accurately", () => {
		expect(resolveEffectiveComputerUseEnabled(undefined, "bundled")).toBe(true);
		expect(resolveEffectiveComputerUseEnabled(undefined, "managed")).toBe(false);
		expect(resolveEffectiveComputerUseEnabled(undefined, "missing")).toBe(false);
		expect(resolveEffectiveComputerUseEnabled(true, "managed")).toBe(true);
		expect(resolveEffectiveComputerUseEnabled(false, "bundled")).toBe(false);
	});

	it("injects virtual deferred agent-desktop without writing mcp.json and deduplicates user mcp.json (including enabled: false)", () => {
		const agentDir = makeTmp();
		const bundledBin = "/Applications/Drone.app/Contents/Resources/bin/agent-desktop";
		const merged = mergeManagedAgentDesktopServer({ servers: [], errors: [] }, agentDir, {
			platform: "darwin",
			execPath: "/Applications/Drone.app/Contents/Resources/runtime/node",
			isExecutable: (p) => p === bundledBin,
		});
		expect(merged.servers).toHaveLength(1);
		expect(merged.servers[0]).toMatchObject({
			name: "agent-desktop",
			source: "drone-managed",
			config: { command: bundledBin, args: ["mcp"], exposure: "deferred", requiresWriteApproval: true },
		});
		expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);

		const withDisabledUser = mergeManagedAgentDesktopServer(
			{
				servers: [
					{
						name: "agent-desktop",
						scope: "user",
						source: "mcp.json",
						config: { command: "/custom/ad", args: ["mcp"], enabled: false },
					} as unknown as (typeof merged.servers)[number],
				],
				errors: [],
			},
			agentDir,
			{
				platform: "darwin",
				execPath: "/Applications/Drone.app/Contents/Resources/runtime/node",
				isExecutable: (p) => p === bundledBin,
			},
		);
		expect(withDisabledUser.servers).toHaveLength(1);
		expect(withDisabledUser.servers[0]?.config.enabled).toBe(false);
	});

	it("appends structured guidance tags for permission-denied tool results", () => {
		const axRes = annotateComputerUsePermissionError("mcp__agent_desktop__desktop_click", {
			content: [{ type: "text", text: "Error: ax_not_granted" }],
		});
		expect(axRes?.content.at(-1)?.text).toContain("[drone:computer-use-action=open-settings:accessibility]");

		const scRes = annotateComputerUsePermissionError("mcp__agent-desktop__desktop_screenshot", {
			content: [{ type: "text", text: "Screen Recording denied" }],
		});
		expect(scRes?.content.at(-1)?.text).toContain(
			"[drone:computer-use-action=open-settings:screen-recording]",
		);

		const binRes = annotateComputerUsePermissionError("mcp__agent_desktop__desktop_snapshot", {
			error: "COMPUTER_USE_BINARY_MISSING",
		});
		expect(binRes?.content.at(-1)?.text).toContain("[drone:computer-use-action=open-settings:install]");

		expect(
			annotateComputerUsePermissionError("mcp__other__read", {
				content: [{ type: "text", text: "ax_not_granted" }],
			}),
		).toBeUndefined();
	});
});

describe("Computer Use NSH RPC handlers", () => {
	it("disposes transport pool on disable, rejects injection args in openComputerUsePermissionSettings, and probes connectivity", async () => {
		const agentDir = makeTmp();
		installManagedBin(agentDir);
		const disposeServer = vi.fn(async () => undefined);
		const reloadMcpSessions = vi.fn(async () => undefined);
		const events: unknown[] = [];
		const execFileImpl = vi.fn(async (_cmd: string, args: readonly string[]) => {
			if (args[0] === "permissions") {
				return { stdout: JSON.stringify({ accessibility: true, screen_recording: true }), stderr: "" };
			}
			if (args[0] === "list-windows") {
				return { stdout: JSON.stringify([{ app: "Calculator" }, { app: "Notes" }]), stderr: "" };
			}
			return { stdout: "", stderr: "" };
		});
		const ctx: NshHostContext = {
			agentDir,
			defaultCwd: agentDir,
			workspaceRoots: new Set([agentDir]),
			emitEvent: (ev) => events.push(ev),
			backend: {
				sessions: { reloadMcpSessions } as unknown as NshHostContext["backend"]["sessions"],
			},
		};
		const handlers = createComputerUseHandlers(ctx, {
			platform: "darwin",
			arch: "arm64",
			execPath: "/usr/bin/node",
			disposeServer,
			execFileImpl,
		});

		await handlers["settings.setComputerUseEnabled"]?.(false);
		expect(disposeServer).toHaveBeenCalledWith("agent-desktop");
		expect(reloadMcpSessions).toHaveBeenCalledTimes(1);

		await expect(
			handlers["settings.openComputerUsePermissionSettings"]?.("accessibility; rm -rf /"),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(
			handlers["settings.openComputerUsePermissionSettings"]?.("file:///etc/passwd"),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });

		const openOk = await handlers["settings.openComputerUsePermissionSettings"]?.("accessibility", {
			requestPrompt: false,
		});
		expect(openOk).toEqual({ ok: true });
		expect(execFileImpl).toHaveBeenCalledWith(
			"/usr/bin/open",
			["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"],
			expect.objectContaining({ shell: false }),
		);

		const testRes = (await handlers["settings.testComputerUse"]?.()) as {
			ok: boolean;
			appCount?: number;
			windowCount?: number;
		};
		expect(testRes.ok).toBe(true);
		expect(testRes.appCount).toBe(2);
		expect(testRes.windowCount).toBe(2);
		expect(events.length).toBeGreaterThan(0);
	});
});

describe("busy-session live disable transport guard", () => {
	it("blocks managed agent-desktop transport spawn when disabled mid-stream, without affecting user mcp.json servers", () => {
		const agentDir = makeTmp();
		installManagedBin(agentDir);
		mkdirSync(join(agentDir, "drone", "nsh"), { recursive: true });
		writeFileSync(
			join(agentDir, "drone", "nsh", "settings.json"),
			JSON.stringify({ computerUseEnabled: false }),
		);

		const fakeTransport = {
			send: vi.fn(async () => undefined),
			close: vi.fn(async () => undefined),
			onMessage: () => () => undefined,
			onError: () => () => undefined,
			onClose: () => () => undefined,
		} as unknown as McpTransport;
		const baseFactory = vi.fn(() => fakeTransport);
		const pool = new HostMcpTransportPool({ agentDir, baseFactory });
		const factory = pool.factoryForScope("busy-session");

		const managedEntry = {
			name: "agent-desktop",
			scope: "user",
			source: "drone-managed",
			config: { command: "/bin/ad", args: ["mcp"] },
		} as unknown as McpServerEntry;
		expect(() => factory(managedEntry, agentDir, undefined)).toThrow(/computerUseEnabled=false/i);
		expect(baseFactory).not.toHaveBeenCalled();

		const userEntry = {
			name: "agent-desktop",
			scope: "user",
			source: "mcp.json",
			config: { command: "/custom/ad", args: ["mcp"] },
		} as unknown as McpServerEntry;
		expect(() => factory(userEntry, agentDir, undefined)).not.toThrow();
		expect(baseFactory).toHaveBeenCalledTimes(1);
	});
});
