import { expect, it, vi } from "vitest";
import {
	AGENT_DESKTOP_GUIDE_COMMAND,
	AGENT_DESKTOP_STATUS_COMMAND,
	probeAgentDesktopStatus,
	resolveAgentDesktopServerCommand,
} from "./agent-desktop-runtime";

it("prefers global agent-desktop binary on PATH and falls back to npx -y agent-desktop mcp", () => {
	const globalRes = resolveAgentDesktopServerCommand({
		envPath: "/usr/local/bin:/opt/homebrew/bin",
		platform: "darwin",
		isExecutable: (p) => p === "/opt/homebrew/bin/agent-desktop",
	});
	expect(globalRes).toEqual({
		command: "agent-desktop",
		args: ["mcp"],
		source: "global-binary",
	});

	const fallbackRes = resolveAgentDesktopServerCommand({
		envPath: "/usr/local/bin:/usr/bin",
		platform: "darwin",
		isExecutable: () => false,
	});
	expect(fallbackRes).toEqual({
		command: "npx",
		args: ["-y", "agent-desktop", "mcp"],
		source: "npx-fallback",
	});

	const winRes = resolveAgentDesktopServerCommand({
		envPath: "C:\\Tools;C:\\Users\\dev\\.cargo\\bin",
		platform: "win32",
		isExecutable: (p) => p.endsWith("agent-desktop.exe"),
	});
	expect(winRes).toEqual({
		command: "agent-desktop",
		args: ["mcp"],
		source: "global-binary",
	});
});

it("returns ok=true when status probe passes and actionable macOS TCC guidance when permissions are missing", async () => {
	const execOk = vi.fn(async () => ({
		stdout: "Accessibility: granted\nScreen Recording: granted\n",
		stderr: "",
	}));
	const okRes = await probeAgentDesktopStatus({
		envPath: "/opt/homebrew/bin",
		platform: "darwin",
		isExecutable: () => true,
		execFileImpl: execOk,
	});
	expect(execOk).toHaveBeenCalledWith(
		"agent-desktop",
		["status"],
		expect.objectContaining({ windowsHide: true }),
	);
	expect(okRes).toMatchObject({
		ok: true,
		source: "global-binary",
		missingPermissions: [],
		guideCommand: AGENT_DESKTOP_GUIDE_COMMAND,
		statusCommand: AGENT_DESKTOP_STATUS_COMMAND,
	});

	const execDenied = vi.fn(async () => ({
		stdout: "Accessibility: denied\nScreen Recording: not granted\n",
		stderr: "",
	}));
	const deniedRes = await probeAgentDesktopStatus({
		envPath: "/usr/bin",
		platform: "darwin",
		isExecutable: () => false,
		execFileImpl: execDenied,
	});
	expect(execDenied).toHaveBeenCalledWith(
		"npx",
		["-y", "agent-desktop", "status"],
		expect.objectContaining({ windowsHide: true }),
	);
	expect(deniedRes.ok).toBe(false);
	expect(deniedRes.source).toBe("npx-fallback");
	expect(deniedRes.missingPermissions).toEqual(["Accessibility (辅助功能)", "Screen Recording (屏幕录制)"]);
	expect(deniedRes.guidance).toContain("Accessibility (辅助功能)");
	expect(deniedRes.guidance).toContain("Screen Recording (屏幕录制)");
	expect(deniedRes.guidance).toContain(AGENT_DESKTOP_GUIDE_COMMAND);
	expect(deniedRes.guidance).toContain(AGENT_DESKTOP_STATUS_COMMAND);
});
