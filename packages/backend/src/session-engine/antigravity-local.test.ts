import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Provider } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	LOCAL_AGY_LOGIN_MARKER,
	wrapAntigravityProvider,
} from "./antigravity-acp";
import {
	ANTIGRAVITY_DOWNLOAD_URL,
	detectAntigravityStatus,
	ensureAntigravityAcpConfig,
	getRuntimeEnvironmentStatus,
	readPiSdkVersion,
	resolveLocalAgyBinary,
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

it("reads the real installed Pi SDK version from package.json", () => {
	expect(readPiSdkVersion()).toMatch(/^\d+\.\d+\.\d+/u);
});

it("detects Pi SDK, local Pi CLI, local agy CLI 1.5.23, and signed-in Google account without leaking tokens", async () => {
	const homeDir = await makeTempDir("drone-home-");
	const agentDir = await makeTempDir("drone-agent-");
	const localBinDir = join(homeDir, ".local", "bin");
	const agyBin = await createFakeBin(localBinDir, "agy");
	const piBin = await createFakeBin(localBinDir, "pi");

	await mkdir(join(homeDir, ".gemini"), { recursive: true });
	await writeFile(
		join(homeDir, ".gemini", "google_accounts.json"),
		JSON.stringify({ active: "wimerdebrie@gmail.com" }),
		"utf8",
	);
	await writeFile(
		join(homeDir, ".gemini", "oauth_creds.json"),
		JSON.stringify({ refresh_token: "synthetic-placeholder-not-real" }),
		"utf8",
	);

	const execFile = vi.fn(async (file: string, args: readonly string[]) => {
		if (file === agyBin && args[0] === "--version") return { stdout: "agy 1.5.23\n", stderr: "" };
		if (file === piBin && args[0] === "--version") return { stdout: "1.8.0\n", stderr: "" };
		throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
	});

	const status = await getRuntimeEnvironmentStatus({
		agentDir,
		homeDir,
		env: { PATH: "" },
		platform: "darwin",
		execFile,
		keychainHasEntry: async () => false,
	});

	expect(status.piSdkVersion).toBe(readPiSdkVersion());
	expect(status.piCliVersion).toBe("1.8.0");
	expect(status.antigravity).toEqual({
		installed: true,
		source: "agy-cli",
		version: "1.5.23",
		loggedIn: true,
		account: "wimerdebrie@gmail.com",
		authMode: "local-cli",
	});
	expect(JSON.stringify(status)).not.toContain("synthetic-placeholder-not-real");
});

it("detects managed-acp install receipt and profile-oauth credentials", async () => {
	const homeDir = await makeTempDir("drone-home-");
	const agentDir = await makeTempDir("drone-agent-");
	const managedDir = join(homeDir, ".local", "opt", "agy-acp", "current");
	const profileDir = join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp");
	await mkdir(managedDir, { recursive: true });
	await mkdir(profileDir, { recursive: true });
	await writeFile(join(managedDir, "install-receipt.json"), JSON.stringify({ version: "1.4.9" }), "utf8");
	await writeFile(
		join(profileDir, "acp_token.json"),
		JSON.stringify({ refresh_token: "synthetic-profile-token" }),
		"utf8",
	);

	const detected = await detectAntigravityStatus({
		agentDir,
		homeDir,
		env: { PATH: "" },
		platform: "linux",
		keychainHasEntry: async () => false,
	});

	expect(detected.installed).toBe(true);
	expect(detected.source).toBe("managed-acp");
	expect(detected.version).toBe("1.4.9");
	expect(detected.loggedIn).toBe(true);
	expect(detected.authMode).toBe("profile-oauth");
	expect(detected.account).toBeNull();
});

it("handles agy update success and website-install fallback cleanly", async () => {
	const homeDir = await makeTempDir("drone-home-");
	const agentDir = await makeTempDir("drone-agent-");
	const agyBin = await createFakeBin(join(homeDir, ".local", "bin"), "agy");

	let currentVersion = "1.5.23";
	const execSuccess = vi.fn(async (_file: string, args: readonly string[]) => {
		if (args[0] === "--version") return { stdout: `${currentVersion}\n`, stderr: "" };
		if (args[0] === "update") {
			currentVersion = "1.5.24";
			return { stdout: "Updated successfully\n", stderr: "" };
		}
		return { stdout: "", stderr: "" };
	});

	const updated = await updateAntigravityRuntime({
		agentDir,
		homeDir,
		env: { PATH: "" },
		platform: "darwin",
		execFile: execSuccess,
		keychainHasEntry: async () => false,
	});
	expect(updated).toEqual({
		ok: true,
		updated: true,
		version: "1.5.24",
		message: "已更新至 agy 1.5.24",
	});
	expect(execSuccess).toHaveBeenCalledWith(agyBin, ["update"], expect.any(Object));

	const execWebsite = vi.fn(async (_file: string, args: readonly string[]) => {
		if (args[0] === "--version") return { stdout: "1.5.24\n", stderr: "" };
		throw new Error("Self-update disabled: please install from website");
	});
	const fallback = await updateAntigravityRuntime({
		agentDir,
		homeDir,
		env: { PATH: "" },
		platform: "darwin",
		execFile: execWebsite,
		keychainHasEntry: async () => false,
	});
	expect(fallback).toEqual({
		ok: false,
		updated: false,
		version: "1.5.24",
		message: "当前安装渠道需从官网安装包更新",
		downloadUrl: ANTIGRAVITY_DOWNLOAD_URL,
	});
});

it("creates agy 1.5-safe default config and downgrades yolo to default when local agy CLI is present", async () => {
	const agentDir = await makeTempDir("drone-agent-");
	const configPath = join(agentDir, "antigravity-acp-provider", "config.json");

	ensureAntigravityAcpConfig(agentDir, true);
	expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
		permissions: "default",
		runtimeUpdates: "automatic",
	});

	await writeFile(
		configPath,
		JSON.stringify({ permissions: "yolo", runtimeUpdates: "notify", toolActivity: "full" }),
		"utf8",
	);
	const beforeIno = (await import("node:fs")).statSync(configPath).ino;
	ensureAntigravityAcpConfig(agentDir, true);
	const afterIno = (await import("node:fs")).statSync(configPath).ino;
	if (process.platform !== "win32") expect(afterIno).not.toBe(beforeIno);
	expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
		permissions: "default",
		runtimeUpdates: "notify",
		toolActivity: "full",
	});
});

it("wraps antigravity-acp provider auth check/resolve and refreshModels for local CLI login", async () => {
	const refreshSpy = vi.fn(async () => undefined);
	const baseProvider = {
		id: ANTIGRAVITY_ACP_PROVIDER_ID,
		name: "Google Antigravity (ACP)",
		auth: {
			apiKey: {
				name: "Antigravity Gemini API key",
				check: vi.fn(async () => undefined),
				resolve: vi.fn(async () => undefined),
			},
		},
		getModels: () => [],
		refreshModels: refreshSpy,
	} as unknown as Provider<Api>;

	const wrapped = wrapAntigravityProvider(baseProvider, async () => ({
		installed: true,
		source: "agy-cli",
		version: "1.5.23",
		loggedIn: true,
		account: "wimerdebrie@gmail.com",
		authMode: "local-cli",
		binaryPath: "/usr/local/bin/agy",
	}));

	const checkResult = await wrapped.auth?.apiKey?.check?.({
		ctx: { env: async () => undefined },
		credential: undefined,
	} as never);
	expect(checkResult).toEqual({
		type: "api_key",
		source: "本机已登录 (wimerdebrie@gmail.com)",
	});

	const resolveResult = await wrapped.auth?.apiKey?.resolve?.({
		ctx: { env: async () => undefined },
		credential: undefined,
	} as never);
	expect(resolveResult).toEqual({
		auth: { apiKey: LOCAL_AGY_LOGIN_MARKER },
		source: "本机已登录 (wimerdebrie@gmail.com)",
	});

	const originalGeminiKey = process.env.GEMINI_API_KEY;
	delete process.env.GEMINI_API_KEY;
	try {
		await wrapped.refreshModels?.({ allowNetwork: true, publish: vi.fn() } as never);
		expect(refreshSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				allowNetwork: true,
				credential: { type: "api_key", key: LOCAL_AGY_LOGIN_MARKER },
			}),
		);
	} finally {
		if (originalGeminiKey !== undefined) process.env.GEMINI_API_KEY = originalGeminiKey;
	}
});

it("rejects unsafe AGY_BIN values (relative path, directory, null byte, nonexistent) and falls back", async () => {
	const homeDir = await makeTempDir("drone-home-");
	const fallbackBin = await createFakeBin(join(homeDir, ".local", "bin"), "agy");
	const dirCandidate = await makeTempDir("drone-agy-dir-");

	expect(resolveLocalAgyBinary({ homeDir, env: { AGY_BIN: "./agy", PATH: "" }, platform: "darwin" })).toBe(
		fallbackBin,
	);
	expect(
		resolveLocalAgyBinary({ homeDir, env: { AGY_BIN: dirCandidate, PATH: "" }, platform: "darwin" }),
	).toBe(fallbackBin);
	expect(
		resolveLocalAgyBinary({
			homeDir,
			env: { AGY_BIN: `${fallbackBin}\0injected`, PATH: "" },
			platform: "darwin",
		}),
	).toBe(fallbackBin);
	expect(
		resolveLocalAgyBinary({ homeDir, env: { AGY_BIN: "/nonexistent/agy", PATH: "" }, platform: "darwin" }),
	).toBe(fallbackBin);
});

it("coalesces concurrent updateAntigravityRuntime calls and sanitizes timeout/secret errors", async () => {
	const homeDir = await makeTempDir("drone-home-");
	const agentDir = await makeTempDir("drone-agent-");
	await createFakeBin(join(homeDir, ".local", "bin"), "agy");

	let updateCalls = 0;
	let releaseUpdate: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		releaseUpdate = resolve;
	});
	const execConcurrent = vi.fn(async (_file: string, args: readonly string[]) => {
		if (args[0] === "--version") return { stdout: "1.5.23\n", stderr: "" };
		if (args[0] === "update") {
			updateCalls += 1;
			await gate;
			return { stdout: "up to date\n", stderr: "" };
		}
		return { stdout: "", stderr: "" };
	});

	const opts = {
		agentDir,
		homeDir,
		env: { PATH: "" },
		platform: "darwin" as const,
		execFile: execConcurrent,
		keychainHasEntry: async () => false,
	};
	const p1 = updateAntigravityRuntime(opts);
	const p2 = updateAntigravityRuntime(opts);
	releaseUpdate?.();
	const [r1, r2] = await Promise.all([p1, p2]);
	expect(updateCalls).toBe(1);
	expect(r1).toEqual(r2);

	const secretFail = await updateAntigravityRuntime({
		...opts,
		execFile: vi.fn(async (_file: string, args: readonly string[]) => {
			if (args[0] === "--version") return { stdout: "1.5.23\n", stderr: "" };
			throw Object.assign(new Error("Command failed: agy update"), {
				stderr:
					"\u001b[31mAuth error Bearer secret_bearer_999 ya29.fake_oauth_token AIzaFakeApiKey1234567890 refresh_token=topsecret\u001b[0m\n",
			});
		}),
	});
	expect(secretFail.ok).toBe(false);
	expect(secretFail.downloadUrl).toBe(ANTIGRAVITY_DOWNLOAD_URL);
	expect(secretFail.message).not.toContain("secret_bearer_999");
	expect(secretFail.message).not.toContain("ya29.fake_oauth_token");
	expect(secretFail.message).not.toContain("AIzaFakeApiKey1234567890");
	expect(secretFail.message).not.toContain("topsecret");

	const timeoutFail = await updateAntigravityRuntime({
		...opts,
		execFile: vi.fn(async (_file: string, args: readonly string[]) => {
			if (args[0] === "--version") return { stdout: "1.5.23\n", stderr: "" };
			throw Object.assign(new Error("timed out"), { killed: true, code: "ETIMEDOUT" });
		}),
	});
	expect(timeoutFail.ok).toBe(false);
	expect(timeoutFail.message).toContain("更新超时");
});

it("does not synthesize LOCAL_AGY_LOGIN_MARKER when detected authMode is not local-cli", async () => {
	const refreshSpy = vi.fn(async () => undefined);
	const baseProvider = {
		id: ANTIGRAVITY_ACP_PROVIDER_ID,
		name: "Google Antigravity (ACP)",
		auth: {
			apiKey: {
				name: "Antigravity Gemini API key",
				check: vi.fn(async () => undefined),
				resolve: vi.fn(async () => undefined),
			},
		},
		getModels: () => [],
		refreshModels: refreshSpy,
	} as unknown as Provider<Api>;

	for (const authMode of ["api-key", "profile-oauth", "none"] as const) {
		const wrapped = wrapAntigravityProvider(baseProvider, async () => ({
			installed: true,
			source: "agy-cli",
			version: "1.5.23",
			loggedIn: authMode !== "none",
			account: null,
			authMode,
			binaryPath: "/usr/local/bin/agy",
		}));
		expect(
			await wrapped.auth?.apiKey?.check?.({
				ctx: { env: async () => undefined },
				credential: undefined,
			} as never),
		).toBeUndefined();
		expect(
			await wrapped.auth?.apiKey?.resolve?.({
				ctx: { env: async () => undefined },
				credential: undefined,
			} as never),
		).toBeUndefined();
	}
});

it("skips darwin keychain probe when homeDir/.gemini does not exist", async () => {
	const homeDir = await makeTempDir("drone-home-");
	const agentDir = await makeTempDir("drone-agent-");
	const execFile = vi.fn(async () => ({ stdout: "", stderr: "" }));
	const base = { agentDir, homeDir, env: { PATH: "" }, platform: "darwin" as const, includeVersion: false };
	expect((await detectAntigravityStatus({ ...base, execFile })).authMode).toBe("none");
	expect(execFile).not.toHaveBeenCalled();
	await mkdir(join(homeDir, ".gemini"), { recursive: true });
	expect((await detectAntigravityStatus({ ...base, execFile })).authMode).toBe("local-cli");
	expect(execFile).toHaveBeenCalledTimes(1);
});
