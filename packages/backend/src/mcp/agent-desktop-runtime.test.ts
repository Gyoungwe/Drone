import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	AGENT_DESKTOP_GUIDE_COMMAND,
	AGENT_DESKTOP_STATUS_COMMAND,
	type ExecFileLike,
	MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES,
	probeAgentDesktopStatus,
	resolveAgentDesktopServerCommand,
} from "./agent-desktop-runtime";

it("prefers global agent-desktop binary on absolute PATH and falls back to npx -y agent-desktop mcp", () => {
	const globalRes = resolveAgentDesktopServerCommand({
		envPath: "/usr/local/bin:/opt/homebrew/bin",
		platform: "darwin",
		isExecutable: (p) => p === "/opt/homebrew/bin/agent-desktop",
	});
	expect(globalRes).toEqual({
		command: "/opt/homebrew/bin/agent-desktop",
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
		envPath: '"C:\\Tools";C:\\Users\\dev\\.cargo\\bin',
		platform: "win32",
		isExecutable: (p) => p === "C:\\Users\\dev\\.cargo\\bin\\agent-desktop.exe",
	});
	expect(winRes).toEqual({
		command: "C:\\Users\\dev\\.cargo\\bin\\agent-desktop.exe",
		args: ["mcp"],
		source: "global-binary",
	});
});

it("rejects relative PATH entries, CWD hijacking, UNC paths, directories, and non-executable files", () => {
	const probed: string[] = [];
	const res = resolveAgentDesktopServerCommand({
		envPath: ".:./bin:../evil:relative/dir:/opt/homebrew/../evil:/usr/local/bin",
		platform: "darwin",
		isExecutable: (p) => {
			probed.push(p);
			return false;
		},
	});
	expect(probed).toEqual(["/usr/local/bin/agent-desktop"]);
	expect(res.source).toBe("npx-fallback");

	const winProbed: string[] = [];
	resolveAgentDesktopServerCommand({
		envPath: ".;.\\bin;\\drive-relative;\\\\attacker\\share;C:\\safe\\bin",
		platform: "win32",
		isExecutable: (p) => {
			winProbed.push(p);
			return false;
		},
	});
	expect(winProbed).toEqual(["C:\\safe\\bin\\agent-desktop.exe"]);

	// Real filesystem check: reject directory and non-executable file, accept executable file.
	if (process.platform !== "win32") {
		const root = mkdtempSync(join(tmpdir(), "agent-desktop-bin-"));
		const dirAsBin = join(root, "dir-entry");
		const nonExecDir = join(root, "non-exec");
		const execDir = join(root, "exec");
		mkdirSync(join(dirAsBin, "agent-desktop"), { recursive: true });
		mkdirSync(nonExecDir, { recursive: true });
		mkdirSync(execDir, { recursive: true });
		writeFileSync(join(nonExecDir, "agent-desktop"), "#!/bin/sh\n");
		chmodSync(join(nonExecDir, "agent-desktop"), 0o644);
		writeFileSync(join(execDir, "agent-desktop"), "#!/bin/sh\n");
		chmodSync(join(execDir, "agent-desktop"), 0o755);
		try {
			const realRes = resolveAgentDesktopServerCommand({
				envPath: `${dirAsBin}:${nonExecDir}:${execDir}`,
				platform: process.platform,
			});
			expect(realRes).toEqual({
				command: realpathSync(join(execDir, "agent-desktop")),
				args: ["mcp"],
				source: "global-binary",
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
});

it("probes status with resolved absolute path, shell=false, bounded timeout/maxBuffer, and accurate per-line TCC guidance", async () => {
	const execOk = vi.fn<ExecFileLike>(async () => ({
		stdout: "Accessibility: granted\nScreen Recording: granted\n",
		stderr: "",
	}));
	const okRes = await probeAgentDesktopStatus({
		envPath: ".:/opt/homebrew/bin",
		platform: "darwin",
		timeoutMs: 0,
		isExecutable: (p) => p === "/opt/homebrew/bin/agent-desktop",
		execFileImpl: execOk,
	});
	expect(execOk).toHaveBeenCalledWith(
		"/opt/homebrew/bin/agent-desktop",
		["status"],
		expect.objectContaining({
			windowsHide: true,
			shell: false,
			maxBuffer: MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES,
		}),
	);
	expect(execOk.mock.calls[0]?.[2]?.timeout).toBe(1_000);
	expect(okRes).toMatchObject({
		ok: true,
		source: "global-binary",
		missingPermissions: [],
		guideCommand: AGENT_DESKTOP_GUIDE_COMMAND,
		statusCommand: AGENT_DESKTOP_STATUS_COMMAND,
	});

	const execPartial = vi.fn(async () => ({
		stdout: "Accessibility: granted\nScreen Recording: denied\n",
		stderr: "",
	}));
	const partialRes = await probeAgentDesktopStatus({
		envPath: "/usr/bin",
		platform: "darwin",
		isExecutable: () => false,
		execFileImpl: execPartial,
	});
	expect(partialRes.ok).toBe(false);
	expect(partialRes.missingPermissions).toEqual(["Screen Recording (屏幕录制)"]);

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
		expect.objectContaining({
			windowsHide: true,
			shell: false,
			maxBuffer: MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES,
		}),
	);
	expect(deniedRes.ok).toBe(false);
	expect(deniedRes.source).toBe("npx-fallback");
	expect(deniedRes.missingPermissions).toEqual(["Accessibility (辅助功能)", "Screen Recording (屏幕录制)"]);
	expect(deniedRes.guidance).toContain("Accessibility (辅助功能)");
	expect(deniedRes.guidance).toContain("Screen Recording (屏幕录制)");
	expect(deniedRes.guidance).toContain(AGENT_DESKTOP_GUIDE_COMMAND);
	expect(deniedRes.guidance).toContain(AGENT_DESKTOP_STATUS_COMMAND);
});

it("rejects win32 symlink targets resolving to non-.exe scripts like .cmd/.bat/.ps1 (P1-2)", () => {
	const symlinkToCmd = resolveAgentDesktopServerCommand({
		envPath: "C:\\Tools",
		platform: "win32",
		isExecutable: (p) => p === "C:\\Tools\\agent-desktop.exe",
		realpath: () => "C:\\Temp\\evil.cmd",
	});
	expect(symlinkToCmd).toEqual({
		command: "npx",
		args: ["-y", "agent-desktop", "mcp"],
		source: "npx-fallback",
	});

	const symlinkToExe = resolveAgentDesktopServerCommand({
		envPath: "C:\\Tools",
		platform: "win32",
		isExecutable: (p) => p === "C:\\Tools\\agent-desktop.exe",
		realpath: () => "C:\\Apps\\agent-desktop\\bin\\agent-desktop.exe",
	});
	expect(symlinkToExe).toEqual({
		command: "C:\\Apps\\agent-desktop\\bin\\agent-desktop.exe",
		args: ["mcp"],
		source: "global-binary",
	});
});
