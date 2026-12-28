import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	managedAgentDesktopBinaryPath,
	managedAgentDesktopDir,
	managedAgentDesktopMetaPath,
	sha256Hex,
} from "./agent-desktop-installer";
import { AGENT_DESKTOP_MANIFEST } from "./agent-desktop-manifest";
import {
	AGENT_DESKTOP_GUIDE_COMMAND,
	AGENT_DESKTOP_STATUS_COMMAND,
	type ExecFileLike,
	MAX_AGENT_DESKTOP_PROBE_BUFFER_BYTES,
	probeAgentDesktopPermissionsJson,
	probeAgentDesktopStatus,
	resolveAgentDesktopServerCommand,
	resolveManagedAgentDesktopBinary,
} from "./agent-desktop-runtime";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "agent-desktop-rt-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function installMockManagedBinary(agentDir: string, content = "#!/bin/sh\necho ok\n"): string {
	const binDir = managedAgentDesktopDir(agentDir);
	mkdirSync(binDir, { recursive: true, mode: 0o700 });
	const binPath = managedAgentDesktopBinaryPath(agentDir, "darwin");
	writeFileSync(binPath, content, { mode: 0o755 });
	chmodSync(binPath, 0o755);
	writeFileSync(
		managedAgentDesktopMetaPath(agentDir),
		JSON.stringify({
			schemaVersion: 1,
			version: "1.4.1",
			archiveSha256: AGENT_DESKTOP_MANIFEST[`darwin/${process.arch === "x64" ? "x64" : "arm64"}`].sha256,
			binarySha256: sha256Hex(Buffer.from(content)),
			platform: "darwin",
			arch: process.arch === "x64" ? "x64" : "arm64",
			installedAt: new Date().toISOString(),
		}),
		{ mode: 0o600 },
	);
	return binPath;
}

describe("resolveManagedAgentDesktopBinary priority & tamper detection", () => {
	it("enforces bundled > managed > missing priority and never falls back to npx", () => {
		const agentDir = makeTmp();
		const managedPath = installMockManagedBinary(agentDir);
		const bundledExec = "/Applications/Drone.app/Contents/Resources/runtime/node";
		const expectedBundled = "/Applications/Drone.app/Contents/Resources/bin/agent-desktop";

		const bothRes = resolveManagedAgentDesktopBinary({
			agentDir,
			platform: "darwin",
			execPath: bundledExec,
			isExecutable: (p) => p === expectedBundled,
		});
		expect(bothRes).toMatchObject({
			available: true,
			source: "bundled",
			command: expectedBundled,
			args: ["mcp"],
		});

		const managedOnly = resolveManagedAgentDesktopBinary({
			agentDir,
			platform: "darwin",
			execPath: "/usr/local/bin/node",
		});
		expect(managedOnly).toMatchObject({
			available: true,
			source: "managed",
			command: managedPath,
			args: ["mcp"],
		});

		const emptyDir = makeTmp();
		const missingRes = resolveManagedAgentDesktopBinary({
			agentDir: emptyDir,
			platform: "darwin",
			execPath: "/usr/local/bin/node",
		});
		expect(missingRes).toEqual({ available: false, command: "", args: ["mcp"], source: "missing" });
	});

	it("returns source=corrupted and refuses execution when managed binary is tampered on disk", () => {
		const agentDir = makeTmp();
		const binPath = installMockManagedBinary(agentDir, "#!/bin/sh\necho original\n");
		writeFileSync(binPath, "#!/bin/sh\necho tampered\n", { mode: 0o755 });

		const res = resolveManagedAgentDesktopBinary({
			agentDir,
			platform: "darwin",
			execPath: "/usr/local/bin/node",
		});
		expect(res.available).toBe(false);
		expect(res.source).toBe("corrupted");
		expect(res.command).toBe("");
	});
});

describe("resolveAgentDesktopServerCommand PATH & symlink hardening", () => {
	it("rejects relative PATH entries, CWD hijacking, UNC paths, directories, and non-executable files", () => {
		const probed: string[] = [];
		const res = resolveAgentDesktopServerCommand({
			envPath: ".:./bin:../evil:relative/dir:/opt/homebrew/../evil:/usr/local/bin",
			platform: "darwin",
			execPath: "/usr/bin/node",
			isExecutable: (p) => {
				probed.push(p);
				return false;
			},
		});
		expect(probed).toEqual(["/usr/local/bin/agent-desktop"]);
		expect(res.source).toBe("missing");

		const winProbed: string[] = [];
		resolveAgentDesktopServerCommand({
			envPath: ".;.\\bin;\\drive-relative;\\\\attacker\\share;C:\\safe\\bin",
			platform: "win32",
			execPath: "C:\\node\\node.exe",
			isExecutable: (p) => {
				winProbed.push(p);
				return false;
			},
		});
		expect(winProbed).toEqual(["C:\\safe\\bin\\agent-desktop.exe"]);

		if (process.platform !== "win32") {
			const root = makeTmp();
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
			const realRes = resolveAgentDesktopServerCommand({
				envPath: `${dirAsBin}:${nonExecDir}:${execDir}`,
				platform: process.platform,
				execPath: "/usr/bin/node",
			});
			expect(realRes).toMatchObject({
				available: true,
				command: realpathSync(join(execDir, "agent-desktop")),
				args: ["mcp"],
				source: "global-binary",
			});
		}
	});

	it("rejects win32 symlink targets resolving to non-.exe scripts like .cmd/.bat/.ps1", () => {
		const symlinkToCmd = resolveAgentDesktopServerCommand({
			envPath: "C:\\Tools",
			platform: "win32",
			execPath: "C:\\node\\node.exe",
			isExecutable: (p) => p === "C:\\Tools\\agent-desktop.exe",
			realpath: () => "C:\\Temp\\evil.cmd",
		});
		expect(symlinkToCmd).toEqual({ available: false, command: "", args: ["mcp"], source: "missing" });
	});
});

describe("probeAgentDesktopPermissionsJson & probeAgentDesktopStatus", () => {
	it("invokes permissions without --json, parses real v1.4.1 envelope states, and fails closed on errors/non-JSON", async () => {
		const execGranted = vi.fn<ExecFileLike>(async () => ({
			stdout: JSON.stringify({
				ok: true,
				command: "permissions",
				data: { accessibility: { state: "granted" }, screen_recording: { state: "granted" } },
			}),
			stderr: "",
		}));
		const granted = await probeAgentDesktopPermissionsJson("/bin/ad", {
			platform: "darwin",
			execFileImpl: execGranted,
		});
		expect(execGranted).toHaveBeenCalledWith(
			"/bin/ad",
			["permissions"],
			expect.objectContaining({ shell: false }),
		);
		expect(granted).toMatchObject({ accessibility: "granted", screenRecording: "granted" });

		const noAx = await probeAgentDesktopPermissionsJson("/bin/ad", {
			platform: "darwin",
			execFileImpl: vi.fn<ExecFileLike>(async () => ({
				stdout: JSON.stringify({
					ok: true,
					command: "permissions",
					data: { accessibility: { state: "not_determined" }, screen_recording: { state: "granted" } },
				}),
				stderr: "",
			})),
		});
		expect(noAx).toMatchObject({ accessibility: "denied", screenRecording: "granted" });

		const errEnvelope = await probeAgentDesktopPermissionsJson("/bin/ad", {
			platform: "darwin",
			execFileImpl: vi.fn<ExecFileLike>(async () => ({
				stdout: JSON.stringify({ ok: false, command: "permissions", error: "ax_not_granted" }),
				stderr: "",
			})),
		});
		expect(errEnvelope.accessibility).not.toBe("granted");
		expect(errEnvelope.screenRecording).not.toBe("granted");

		const nonJson = await probeAgentDesktopPermissionsJson("/bin/ad", {
			platform: "darwin",
			execFileImpl: vi.fn<ExecFileLike>(async () => ({
				stdout: "Accessibility: denied\nnot valid json",
				stderr: "",
			})),
		});
		expect(nonJson).toMatchObject({ accessibility: "denied", screenRecording: "unknown" });
		expect(nonJson.accessibility).not.toBe("granted");
		expect(nonJson.screenRecording).not.toBe("granted");
	});
});

describe("probeAgentDesktopStatus", () => {
	it("probes status with resolved absolute path and returns missing guidance without npx fallback", async () => {
		const execOk = vi.fn<ExecFileLike>(async () => ({
			stdout: "Accessibility: granted\nScreen Recording: granted\n",
			stderr: "",
		}));
		const okRes = await probeAgentDesktopStatus({
			envPath: ".:/opt/homebrew/bin",
			platform: "darwin",
			execPath: "/usr/bin/node",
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
		expect(okRes).toMatchObject({
			ok: true,
			source: "global-binary",
			missingPermissions: [],
			guideCommand: AGENT_DESKTOP_GUIDE_COMMAND,
			statusCommand: AGENT_DESKTOP_STATUS_COMMAND,
		});

		const missingRes = await probeAgentDesktopStatus({
			envPath: "/usr/bin",
			platform: "darwin",
			execPath: "/usr/bin/node",
			isExecutable: () => false,
		});
		expect(missingRes.ok).toBe(false);
		expect(missingRes.source).toBe("missing");
	});
});
