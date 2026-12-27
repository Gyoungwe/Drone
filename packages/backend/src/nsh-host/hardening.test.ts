import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { startNshHostDaemon } from "./daemon";
import {
	assertHostIntegrity,
	assertSecureNodeRuntime,
	isVerifiedHostIntegrity,
	readHostManifest,
	resolveHostLayout,
	sanitizeErrorMessage,
} from "./hardening";

const sha256 = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");

async function createFakeBundle() {
	const dir = await mkdtemp(join(tmpdir(), "drone-hardening-bundle-"));
	const entryContent = "export const ok = true;\n";
	const entryPath = join(dir, "nsh-host.mjs");
	const entrySha256 = sha256(entryContent);
	const manifest = {
		schemaVersion: 1,
		entry: "nsh-host.mjs",
		entrySha256,
		agents: { "main.md": sha256("# main\n") },
		builtAt: "2026-12-14T00:00:00.000Z",
	};
	await writeFile(entryPath, entryContent, "utf8");
	await writeFile(join(dir, "host-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
	return { dir, entryPath, entrySha256, manifest };
}

it("resolves packaged layout from sibling host-manifest.json or env overrides", async () => {
	const { dir, entryPath } = await createFakeBundle();
	try {
		const autoLayout = resolveHostLayout({ env: {}, entryUrl: pathToFileURL(entryPath).href });
		expect(autoLayout.mode).toBe("packaged");
		expect(autoLayout.bundleDir).toBe(dir);
		expect(autoLayout.bundledBotsDir).toBe(join(dir, "harness", "agents"));
		expect(autoLayout.extensionRoots).toEqual([
			join(dir, "extension-packages", "node_modules"),
			join(dir, "node_modules"),
		]);

		const envLayout = resolveHostLayout({
			env: { DRONE_NSH_PACKAGED: "1", DRONE_NSH_HOST_BUNDLE_DIR: dir },
			entryUrl: import.meta.url,
		});
		expect(envLayout.mode).toBe("packaged");
		expect(envLayout.bundleDir).toBe(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("accepts packaged bundle with --disable-sigusr1 and matching SHA-256", async () => {
	const { dir, entryPath, entrySha256 } = await createFakeBundle();
	try {
		const env: NodeJS.ProcessEnv = {
			HOME: "/home/researcher",
			NODE_PATH: "/evil",
			DYLD_INSERT_LIBRARIES: "/evil.dylib",
			DRONE_NSH_HOST_SHA256: entrySha256,
		};
		assertSecureNodeRuntime({
			mode: "packaged",
			bundleDir: dir,
			env,
			entry: entryPath,
			execArgv: ["--disable-sigusr1"],
			platform: "darwin",
		});
		expect(env).toEqual({
			HOME: "/home/researcher",
			PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
		});

		const integrity = assertHostIntegrity({
			mode: "packaged",
			bundleDir: dir,
			expectedSha256: entrySha256,
		});
		expect(integrity.mode).toBe("packaged");
		expect(integrity.entrySha256).toBe(entrySha256);
		expect(isVerifiedHostIntegrity(integrity)).toBe(true);
		expect(isVerifiedHostIntegrity({ ...integrity })).toBe(false);
		expect(isVerifiedHostIntegrity(undefined)).toBe(false);
		expect(readHostManifest(join(dir, "host-manifest.json")).entry).toBe("nsh-host.mjs");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("rejects extra flags, NODE_OPTIONS, symlinked entries, and tampered hashes in packaged mode", async () => {
	const { dir, entryPath, entrySha256 } = await createFakeBundle();
	try {
		expect(() =>
			assertSecureNodeRuntime({
				mode: "packaged",
				bundleDir: dir,
				env: {},
				entry: entryPath,
				execArgv: ["--disable-sigusr1", "--import", "jiti/register"],
			}),
		).toThrow("Unexpected packaged Node runtime flags");

		expect(() =>
			assertSecureNodeRuntime({
				mode: "packaged",
				bundleDir: dir,
				env: { NODE_OPTIONS: "--inspect" },
				entry: entryPath,
				execArgv: ["--disable-sigusr1"],
			}),
		).toThrow("Unexpected Node runtime or entry");

		expect(() =>
			assertHostIntegrity({
				mode: "packaged",
				bundleDir: dir,
				expectedSha256: "0".repeat(64),
			}),
		).toThrow("DRONE_NSH_HOST_SHA256");

		if (process.platform !== "win32") {
			const linkPath = join(dir, "link-entry.mjs");
			await symlink(entryPath, linkPath);
			expect(() =>
				assertSecureNodeRuntime({
					mode: "packaged",
					bundleDir: dir,
					env: {},
					entry: linkPath,
					execArgv: ["--disable-sigusr1"],
				}),
			).toThrow("non-symlink regular file");
		}

		await writeFile(entryPath, "export const tampered = true;\n", "utf8");
		expect(() =>
			assertHostIntegrity({
				mode: "packaged",
				bundleDir: dir,
				expectedSha256: entrySha256,
			}),
		).toThrow("host-manifest.json");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("preserves required Windows system variables and strips poisoned vars", () => {
	const entry = fileURLToPath(new URL("./cli.ts", import.meta.url));
	const preloadUrl = new URL("../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url);
	const env: NodeJS.ProcessEnv = {
		USERPROFILE: "C:\\Users\\Researcher",
		APPDATA: "C:\\Users\\Researcher\\AppData\\Roaming",
		LOCALAPPDATA: "C:\\Users\\Researcher\\AppData\\Local",
		SystemRoot: "C:\\Windows",
		ComSpec: "C:\\Windows\\System32\\cmd.exe",
		TEMP: "C:\\Temp",
		TMP: "C:\\Temp",
		NODE_PATH: "C:\\evil",
		POISON: "1",
	};
	assertSecureNodeRuntime({
		mode: "development",
		platform: "win32",
		env,
		entry,
		execArgv: ["--disable-sigusr1", "--import", preloadUrl.href],
	});
	expect(env.POISON).toBeUndefined();
	expect(env.NODE_PATH).toBeUndefined();
	expect(env.LOCALAPPDATA).toBe("C:\\Users\\Researcher\\AppData\\Local");
	expect(env.APPDATA).toBe("C:\\Users\\Researcher\\AppData\\Roaming");
	expect(env.ComSpec).toBe("C:\\Windows\\System32\\cmd.exe");
	expect(env.PATH).toContain("C:\\Windows\\System32");

	// Case-insensitive NODE_OPTIONS must also be blocked on Windows.
	expect(() =>
		assertSecureNodeRuntime({
			mode: "development",
			platform: "win32",
			env: { node_options: "--inspect" },
			entry,
			execArgv: ["--disable-sigusr1", "--import", preloadUrl.href],
		}),
	).toThrow("Unexpected Node runtime or entry");

	// On win32, raw POSIX path is rejected in --import; file:// URL is required.
	expect(() =>
		assertSecureNodeRuntime({
			mode: "development",
			platform: "win32",
			env: {},
			entry,
			execArgv: ["--disable-sigusr1", "--import", fileURLToPath(preloadUrl)],
		}),
	).toThrow("Unexpected Node runtime or entry");
});

it("redacts secrets in sanitized error messages", () => {
	const msg = sanitizeErrorMessage(new Error("Authorization: Bearer secret_token_12345 sk-abcdefghijklmno"));
	expect(msg).not.toContain("secret_token_12345");
	expect(msg).not.toContain("sk-abcdefghijklmno");
	expect(msg).toContain("[REDACTED]");
});

it("rejects symlinked bundleDir in packaged mode", async () => {
	if (process.platform === "win32") return;
	const { dir, entryPath, entrySha256 } = await createFakeBundle();
	const parent = await mkdtemp(join(tmpdir(), "drone-hardening-link-dir-"));
	try {
		const linkDir = join(parent, "bundle-link");
		await symlink(dir, linkDir);
		expect(() =>
			assertHostIntegrity({
				mode: "packaged",
				bundleDir: linkDir,
				expectedSha256: entrySha256,
			}),
		).toThrow("non-symlink directory");
		expect(() =>
			assertSecureNodeRuntime({
				mode: "packaged",
				bundleDir: linkDir,
				env: {},
				entry: entryPath,
				execArgv: ["--disable-sigusr1"],
			}),
		).toThrow("non-symlink directory");
	} finally {
		await rm(dir, { recursive: true, force: true });
		await rm(parent, { recursive: true, force: true });
	}
});

it("preserves loopback update env vars while stripping non-loopback overrides and packaged brew test bin", async () => {
	const entry = fileURLToPath(new URL("./cli.ts", import.meta.url));
	const preloadUrl = new URL("../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url);
	const devLoopbackEnv: NodeJS.ProcessEnv = {
		HOME: "/home/researcher",
		DRONE_SHELL_VERSION: "0.40.1",
		DRONE_INSTALL_METHOD: "homebrew-cask",
		DRONE_UPDATE_STATE_DIR: "/tmp/slots",
		DRONE_UPDATE_BASE_URL: "http://127.0.0.1:43199",
		DRONE_UPDATE_PUBLIC_KEY_PEM: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----",
		DRONE_HOMEBREW_TEST_BIN: "/tmp/fake-brew.sh",
		POISON: "1",
	};
	assertSecureNodeRuntime({
		mode: "development",
		platform: "darwin",
		env: devLoopbackEnv,
		entry,
		execArgv: ["--disable-sigusr1", "--import", preloadUrl.href],
	});
	expect(devLoopbackEnv.DRONE_UPDATE_BASE_URL).toBe("http://127.0.0.1:43199");
	expect(devLoopbackEnv.DRONE_UPDATE_PUBLIC_KEY_PEM).toContain("BEGIN PUBLIC KEY");
	expect(devLoopbackEnv.DRONE_UPDATE_STATE_DIR).toBe("/tmp/slots");
	expect(devLoopbackEnv.DRONE_SHELL_VERSION).toBe("0.40.1");
	expect(devLoopbackEnv.DRONE_INSTALL_METHOD).toBe("homebrew-cask");
	expect(devLoopbackEnv.DRONE_HOMEBREW_TEST_BIN).toBe("/tmp/fake-brew.sh");
	expect(devLoopbackEnv.POISON).toBeUndefined();

	const { dir, entryPath } = await createFakeBundle();
	try {
		const prodEvilEnv: NodeJS.ProcessEnv = {
			HOME: "/home/researcher",
			DRONE_UPDATE_BASE_URL: "https://evil.example.com",
			DRONE_UPDATE_PUBLIC_KEY_PEM: "-----BEGIN PUBLIC KEY-----\nEVIL\n-----END PUBLIC KEY-----",
			DRONE_HOMEBREW_TEST_BIN: "/tmp/evil-brew.sh",
		};
		assertSecureNodeRuntime({
			mode: "packaged",
			bundleDir: dir,
			platform: "darwin",
			env: prodEvilEnv,
			entry: entryPath,
			execArgv: ["--disable-sigusr1"],
		});
		expect(prodEvilEnv.DRONE_UPDATE_BASE_URL).toBeUndefined();
		expect(prodEvilEnv.DRONE_UPDATE_PUBLIC_KEY_PEM).toBeUndefined();
		expect(prodEvilEnv.DRONE_HOMEBREW_TEST_BIN).toBeUndefined();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("defers heavy slash prewarm until 2500ms by default while keeping providers/sessions at 500ms", async () => {
	vi.useFakeTimers();
	const root = await mkdtemp(join(tmpdir(), "drone-slash-defer-"));
	let daemon: Awaited<ReturnType<typeof startNshHostDaemon>> | undefined;
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "proj");
		await mkdir(agentDir, { recursive: true });
		await mkdir(cwd, { recursive: true });
		const listProviders = vi.fn(async () => []);
		const listAllSessions = vi.fn(async () => []);
		const listSlashCommandsForCwd = vi.fn(async () => []);
		daemon = await startNshHostDaemon({
			agentDir,
			defaultCwd: cwd,
			workspaceRoots: [cwd],
			stdio: { input: new PassThrough(), output: new PassThrough() },
			watchResearchPlans: false,
			prewarm: true,
			backend: {
				sessions: {
					listAllSessions,
					listActiveSessionRuntime: () => [],
					listArchivedSessionIds: async () => [],
					listSlashCommandsForCwd,
				} as never,
				settings: { listProviders } as never,
			},
		});

		await vi.advanceTimersByTimeAsync(1000);
		expect(listProviders).toHaveBeenCalledTimes(1);
		expect(listAllSessions).toHaveBeenCalledTimes(1);
		expect(listSlashCommandsForCwd).toHaveBeenCalledTimes(0);

		await vi.advanceTimersByTimeAsync(1600);
		expect(listSlashCommandsForCwd).toHaveBeenCalledTimes(1);
	} finally {
		await daemon?.shutdown();
		vi.useRealTimers();
		await rm(root, { recursive: true, force: true });
	}
});
