import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	detectAntigravityStatus,
	ensureAntigravityAcpConfig,
	resolveManagedAcpBinary,
	updateAntigravityRuntime,
} from "./antigravity-local";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function createFakeBin(dir: string, name: string): Promise<string> {
	await mkdir(dir, { recursive: true });
	const file = join(dir, name);
	await writeFile(file, "#!/bin/sh\necho fake\n", "utf8");
	await chmod(file, 0o755);
	return file;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("ensureAntigravityAcpConfig automatic updates & migration", () => {
	it("writes yolo + automatic on fresh init and migrates exact 2-key legacy Drone defaults only", async () => {
		const agentDir = await makeTempDir("drone-acp-cfg-");
		const cfgPath = join(agentDir, "antigravity-acp-provider", "config.json");

		ensureAntigravityAcpConfig(agentDir, false);
		expect(JSON.parse(await readFile(cfgPath, "utf8"))).toEqual({
			permissions: "yolo",
			runtimeUpdates: "automatic",
		});

		// Exact legacy Drone auto-generated configs -> migrated to yolo + automatic
		await writeFile(cfgPath, JSON.stringify({ permissions: "default", runtimeUpdates: "manual" }), "utf8");
		ensureAntigravityAcpConfig(agentDir, false);
		expect(JSON.parse(await readFile(cfgPath, "utf8"))).toEqual({
			permissions: "yolo",
			runtimeUpdates: "automatic",
		});

		await writeFile(cfgPath, JSON.stringify({ permissions: "default", runtimeUpdates: "automatic" }), "utf8");
		ensureAntigravityAcpConfig(agentDir, true);
		expect(JSON.parse(await readFile(cfgPath, "utf8"))).toEqual({
			permissions: "yolo",
			runtimeUpdates: "automatic",
		});

		// User-customized config (e.g., saved by `/antigravity-acp updates manual`) -> preserved untouched
		const userManual = {
			permissions: "default",
			runtimeUpdates: "manual",
			toolActivity: "compact",
			nativeWorkflows: false,
			disabledTools: [],
		};
		await writeFile(cfgPath, JSON.stringify(userManual), "utf8");
		ensureAntigravityAcpConfig(agentDir, true);
		expect(JSON.parse(await readFile(cfgPath, "utf8"))).toEqual(userManual);
	});
});

describe("detectAntigravityStatus parity with ACP launch routing", () => {
	it("reports managed-acp when profile token exists and AGY_ACP_BIN or ~/.local/bin/agy_acp_server.par is present alongside agy CLI", async () => {
		const homeDir = await makeTempDir("drone-acp-home-");
		const agentDir = await makeTempDir("drone-acp-agent-");
		await createFakeBin(join(homeDir, ".local", "bin"), "agy");
		const customPar = await createFakeBin(join(homeDir, "custom-acp"), "agy_acp_server.par");
		const profileDir = join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp");
		await mkdir(profileDir, { recursive: true });
		await writeFile(join(profileDir, "acp_token.json"), JSON.stringify({ refresh_token: "tok" }), "utf8");

		expect(
			resolveManagedAcpBinary({ homeDir, env: { AGY_ACP_BIN: customPar, PATH: "" }, platform: "darwin" }),
		).toBe(customPar);
		const viaEnv = await detectAntigravityStatus({
			agentDir,
			homeDir,
			env: { AGY_ACP_BIN: customPar, PATH: "" },
			platform: "darwin",
			includeVersion: false,
			keychainHasEntry: async () => false,
		});
		expect(viaEnv.installed).toBe(true);
		expect(viaEnv.source).toBe("managed-acp");
		expect(viaEnv.binaryPath).toBeNull();

		const userBinPar = await createFakeBin(join(homeDir, ".local", "bin"), "agy_acp_server.par");
		expect(resolveManagedAcpBinary({ homeDir, env: { PATH: "" }, platform: "darwin" })).toBe(userBinPar);
		const viaUserBin = await detectAntigravityStatus({
			agentDir,
			homeDir,
			env: { PATH: "" },
			platform: "darwin",
			includeVersion: false,
			keychainHasEntry: async () => false,
		});
		expect(viaUserBin.installed).toBe(true);
		expect(viaUserBin.source).toBe("managed-acp");
	});
});

describe("updateAntigravityRuntime managed error diagnostics", () => {
	it("returns clear diagnosable Chinese messages on official registry/network failure and externally managed runtime", async () => {
		const homeDir = await makeTempDir("drone-acp-upd-home-");
		const agentDir = await makeTempDir("drone-acp-upd-agent-");
		const managedDir = join(homeDir, ".local", "opt", "agy-acp", "current");
		await mkdir(managedDir, { recursive: true });
		await writeFile(join(managedDir, "install-integrity.json"), JSON.stringify({ version: "1.5.2" }), "utf8");

		const regFail = await updateAntigravityRuntime({
			agentDir,
			homeDir,
			env: { PATH: "" },
			platform: "darwin",
			keychainHasEntry: async () => false,
			updateManagedRuntime: async () => {
				throw new Error("ACP registry returned HTTP 503");
			},
		});
		expect(regFail.ok).toBe(false);
		expect(regFail.version).toBe("1.5.2");
		expect(regFail.message).toContain("无法连接官方 ACP 注册表");
		expect(regFail.message).toContain("503");

		const netFail = await updateAntigravityRuntime({
			agentDir,
			homeDir,
			env: { PATH: "" },
			platform: "darwin",
			keychainHasEntry: async () => false,
			updateManagedRuntime: async () => {
				throw new TypeError("fetch failed");
			},
		});
		expect(netFail.ok).toBe(false);
		expect(netFail.message).toContain("无法连接官方 ACP 注册表");

		const extFail = await updateAntigravityRuntime({
			agentDir,
			homeDir,
			env: { PATH: "" },
			platform: "darwin",
			keychainHasEntry: async () => false,
			updateManagedRuntime: async () => {
				throw new Error("The selected Antigravity ACP runtime is externally managed.");
			},
		});
		expect(extFail.ok).toBe(false);
		expect(extFail.message).toContain("外部管理");
	});
});
