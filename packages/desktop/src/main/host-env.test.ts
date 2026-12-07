import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	applyDefaultKnowledgeDir,
	bootstrapBioEnv,
	type HostEnvDeps,
	parseVmStatAvailableBytes,
	probeHostEnvironment,
} from "./host-env";

function deps(platform: string, outputs: Record<string, string | null>): HostEnvDeps & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		platform,
		exec: async (command, args) => {
			const key = `${command} ${args.join(" ")}`;
			calls.push(key);
			for (const [k, v] of Object.entries(outputs)) if (key.startsWith(k)) return v;
			return null;
		},
		os: {
			release: () => "10.0.22631",
			arch: () => "x64",
			hostname: () => "lab",
			cpus: () => Array.from({ length: 8 }, () => ({ model: " Intel i7 ", speed: 1, times: {} as never })),
			totalmem: () => 32 * 1024 ** 3,
			freemem: () => 8 * 1024 ** 3,
			loadavg: () => [4, 0, 0],
			version: () => "Windows 11 Pro",
		},
		diskPath: "C:\\",
		statfs: async () => ({ blocks: 1000, bsize: 4096, bavail: 250 }),
		now: () => new Date("2026-10-13T00:00:00Z"),
	};
}

describe("probeHostEnvironment (P10)", () => {
	it("probes on Windows with mocked exec", async () => {
		const d = deps("win32", {
			"node --version": "v22.11.0",
			"python --version": "Python 3.12.4",
			"python -m pip list": '[{"name":"numpy"},{"name":"pandas"}]',
			"npm.cmd ls -g": '{"dependencies":{"pnpm":{}}}',
		});
		const env = await probeHostEnvironment(d);
		expect(env.os).toBe("Windows (Windows 11 Pro)");
		expect(env.cpu).toEqual({ model: "Intel i7", cores: 8, loadPercent: null });
		expect(env.tools.find((t) => t.id === "python")?.version).toBe("3.12.4");
		expect(env.tools.find((t) => t.id === "git")?.version).toBeNull();
		expect(env.pythonPackages).toBe(2);
		expect(env.npmPackages).toBe(1);
		expect(env.disk).toEqual({ path: "C:\\", totalBytes: 4096000, freeBytes: 1024000 });
		expect(d.calls.some((c) => c.startsWith("python3"))).toBe(false);
	});
	it("tolerates missing tools and disk errors on Linux", async () => {
		const d = deps("linux", {});
		d.statfs = async () => {
			throw new Error("ENOENT");
		};
		d.exec = async () => {
			throw new Error("spawn ENOENT");
		};
		const env = await probeHostEnvironment(d);
		expect(env.cpu.loadPercent).toBe(50);
		expect(env.disk).toBeNull();
		expect(env.pythonPackages).toBeNull();
		expect(env.tools.every((t) => t.version === null)).toBe(true);
	});
	it("clamps high unix load averages to 100% instead of reporting 500%", async () => {
		const d = deps("darwin", {});
		d.os.loadavg = () => [50, 0, 0];
		const env = await probeHostEnvironment(d);
		expect(env.cpu.loadPercent).toBe(100);
	});
});

describe("parseVmStatAvailableBytes", () => {
	it("counts free, inactive, speculative and purgeable pages as available", () => {
		const output = [
			"Mach Virtual Memory Statistics: (page size of 16384 bytes)",
			"Pages free:                                3000.",
			"Pages active:                            900000.",
			"Pages inactive:                          500000.",
			"Pages speculative:                        20000.",
			"Pages throttled:                              0.",
			"Pages wired down:                        300000.",
			"Pages purgeable:                          10000.",
		].join("\n");
		expect(parseVmStatAvailableBytes(output)).toBe((3000 + 500000 + 20000 + 10000) * 16384);
	});

	it("returns null for unrecognised output", () => {
		expect(parseVmStatAvailableBytes("command not found")).toBeNull();
		expect(parseVmStatAvailableBytes("Mach Virtual Memory Statistics: (page size of 4096 bytes)")).toBeNull();
	});
});

describe("bootstrapBioEnv", () => {
	it("creates an isolated env strictly inside ~/.drone/envs and rejects traversal", async () => {
		const homeDir = mkdtempSync(join(tmpdir(), "drone-bio-env-"));
		const invoked: Array<{ cmd: string; args: string[] }> = [];
		const ok = await bootstrapBioEnv(
			{ envName: "bio-core", manager: "uv" },
			{
				homeDir,
				runCommand: async (cmd, args) => {
					invoked.push({ cmd, args });
					return { ok: true, output: "created" };
				},
			},
		);
		expect(ok.ok).toBe(true);
		expect(ok.envPath).toBe(join(homeDir, ".drone", "envs", "bio-core"));
		expect(invoked).toEqual([{ cmd: "uv", args: ["venv", join(homeDir, ".drone", "envs", "bio-core")] }]);

		const bad = await bootstrapBioEnv({ envName: "../escape", manager: "uv" }, { homeDir });
		expect(bad.ok).toBe(false);

		const outsideDir = mkdtempSync(join(tmpdir(), "drone-bio-outside-"));
		const envsDir = join(homeDir, ".drone", "envs");
		mkdirSync(envsDir, { recursive: true });
		symlinkSync(join(outsideDir, "dangling-target"), join(envsDir, "dangling-env"), "junction");
		const symlinkTarget = await bootstrapBioEnv(
			{ envName: "dangling-env", manager: "uv" },
			{ homeDir, runCommand: async () => ({ ok: true, output: "should-not-run" }) },
		);
		expect(symlinkTarget.ok).toBe(false);
		expect(symlinkTarget.message).toContain("Symlink");

		const badManager = await bootstrapBioEnv({ envName: "bio-core", manager: "pip" as never }, { homeDir });
		expect(badManager.ok).toBe(false);
	});
});

describe("applyDefaultKnowledgeDir", () => {
	it("does not pollute DRONE_KNOWLEDGE_DIR when PI_CODING_AGENT_DIR is explicitly set", () => {
		const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: "/tmp/isolated-agent" };
		applyDefaultKnowledgeDir(env, "/Users/test/Library/Application Support/Drone");
		expect(env.DRONE_KNOWLEDGE_DIR).toBeUndefined();
	});

	it("falls back to userData/knowledge when PI_CODING_AGENT_DIR is unset or blank", () => {
		const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: "   " };
		applyDefaultKnowledgeDir(env, "/Users/test/Library/Application Support/Drone");
		expect(env.DRONE_KNOWLEDGE_DIR).toBe(join("/Users/test/Library/Application Support/Drone", "knowledge"));

		const explicit: NodeJS.ProcessEnv = { DRONE_KNOWLEDGE_DIR: "/custom/knowledge" };
		applyDefaultKnowledgeDir(explicit, "/Users/test/Library/Application Support/Drone");
		expect(explicit.DRONE_KNOWLEDGE_DIR).toBe("/custom/knowledge");
	});
});
