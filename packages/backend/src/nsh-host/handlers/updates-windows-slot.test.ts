import { createHash, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { makeSingleFileTarGz, makeTestKeyPair } from "../../../test/helpers/updates-test-helpers";
import { assertSecureNodeRuntime } from "../hardening";
import { verifyNshHotManifest } from "../nsh-updater-crypto";
import type { HotSlotsState } from "../nsh-updater-slots";
import { buildUpdateStatus, detectInstallMethod } from "./updates-env";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function makeSignedManifest(
	overrides: Record<string, unknown>,
	tarball: Buffer,
	privatePem: string,
): { rawManifest: Buffer; sigBase64: string } {
	const manifest = {
		schemaVersion: 1,
		version: "0.40.2",
		seq: 40_002,
		keyId: "v1",
		publishedAt: "2026-12-15T00:00:00.000Z",
		minShellVersion: "0.40.0",
		bundle: {
			filename: "drone-nsh-core-0.40.2.tgz",
			sha256: sha256(tarball),
			bytes: tarball.byteLength,
		},
		notes: "Release 0.40.2",
		...overrides,
	};
	const rawManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const sigBase64 = sign(null, rawManifest, privatePem).toString("base64");
	return { rawManifest, sigBase64 };
}

async function createFakePackagedBundle() {
	const dir = await mkdtemp(join(tmpdir(), "drone-win-slot-bundle-"));
	const entryContent = "export const host = true;\n";
	const entryPath = join(dir, "nsh-host.mjs");
	const entrySha256 = sha256(entryContent);
	const manifest = {
		schemaVersion: 1,
		entry: "nsh-host.mjs",
		entrySha256,
		agents: { "main.md": sha256("# main\n") },
		builtAt: "2026-12-15T00:00:00.000Z",
	};
	await writeFile(entryPath, entryContent, "utf8");
	await writeFile(join(dir, "host-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
	return { dir, entryPath };
}

describe("detectInstallMethod", () => {
	it("detects windows-portable via override or packaged win32 env", () => {
		expect(detectInstallMethod({ DRONE_INSTALL_METHOD: "windows-portable" }, "win32")).toBe(
			"windows-portable",
		);
		expect(detectInstallMethod({ DRONE_INSTALL_METHOD: "windows-portable" }, "darwin")).toBe(
			"windows-portable",
		);
		expect(detectInstallMethod({ DRONE_NSH_PACKAGED: "1" }, "win32")).toBe("windows-portable");
		expect(detectInstallMethod({}, "win32")).toBe("dev");
	});

	it("detects dmg-portable on packaged darwin without Caskroom", () => {
		const hasCaskroom = existsSync("/opt/homebrew/Caskroom/drone") || existsSync("/usr/local/Caskroom/drone");
		expect(detectInstallMethod({ DRONE_NSH_PACKAGED: "1" }, "darwin")).toBe(
			hasCaskroom ? "homebrew-cask" : "dmg-portable",
		);
	});
});

describe("buildUpdateStatus restartRecommended with DRONE_ACTIVE_HOT_SLOT", () => {
	const activeSlot = "0.40.2-a1b2c3d4";
	const baseState: HotSlotsState = {
		schemaVersion: 1,
		activeSlot,
		activeVersion: "0.40.2",
		previousSlot: null,
		highWaterSeq: 40_002,
		lastCheckedAt: null,
		lastAppliedAt: "2026-12-15T00:00:00.000Z",
		lastCheckResult: null,
	};

	it("clears restartRecommended when DRONE_ACTIVE_HOT_SLOT matches state.activeSlot", () => {
		const status = buildUpdateStatus(
			"0.40.1",
			baseState,
			{ DRONE_ACTIVE_HOT_SLOT: activeSlot, DRONE_NSH_PACKAGED: "1" },
			"win32",
		);
		expect(status.installMethod).toBe("windows-portable");
		expect(status.restartRecommended).toBe(false);
	});

	it("keeps restartRecommended true when DRONE_ACTIVE_HOT_SLOT is missing or stale", () => {
		expect(buildUpdateStatus("0.40.1", baseState, {}, "win32").restartRecommended).toBe(true);
		expect(
			buildUpdateStatus("0.40.1", baseState, { DRONE_ACTIVE_HOT_SLOT: "0.40.1-00000000" }, "win32")
				.restartRecommended,
		).toBe(true);
	});

	it("sets restartRecommended false when activeSlot is null", () => {
		const idle: HotSlotsState = { ...baseState, activeSlot: null, activeVersion: null };
		expect(buildUpdateStatus("0.40.1", idle, {}, "win32").restartRecommended).toBe(false);
	});
});

describe("verifyNshHotManifest entry and entrySha256 validation", () => {
	const { privatePem, publicPem } = makeTestKeyPair();
	const tarball = makeSingleFileTarGz("nsh-host.mjs", "console.log('ok');\n");
	const validHex = "A".repeat(64);

	it("accepts valid entry + entrySha256 and normalizes hex to lowercase", () => {
		const { rawManifest, sigBase64 } = makeSignedManifest(
			{ entry: "nsh-host.mjs", entrySha256: validHex },
			tarball,
			privatePem,
		);
		const res = verifyNshHotManifest(rawManifest, sigBase64, {
			highWaterSeq: 0,
			shellVersion: "0.40.1",
			publicKeys: { v1: publicPem },
			expectedTarballBytes: tarball,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.manifest.entry).toBe("nsh-host.mjs");
			expect(res.manifest.entrySha256).toBe("a".repeat(64));
		}
	});

	it("keeps backward compatibility when both entry and entrySha256 are omitted", () => {
		const { rawManifest, sigBase64 } = makeSignedManifest({}, tarball, privatePem);
		const res = verifyNshHotManifest(rawManifest, sigBase64, {
			highWaterSeq: 0,
			shellVersion: "0.40.1",
			publicKeys: { v1: publicPem },
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.manifest.entry).toBeUndefined();
			expect(res.manifest.entrySha256).toBeUndefined();
		}
	});

	it("rejects partial or malformed entry / entrySha256 combinations", () => {
		const badCases: Record<string, unknown>[] = [
			{ entry: "nsh-host.mjs" },
			{ entrySha256: "a".repeat(64) },
			{ entry: "../evil.mjs", entrySha256: "a".repeat(64) },
			{ entry: "nsh-host.mjs", entrySha256: "not-a-sha256" },
			{ entry: "nsh-host.mjs", entrySha256: "a".repeat(63) },
		];
		for (const bad of badCases) {
			const { rawManifest, sigBase64 } = makeSignedManifest(bad, tarball, privatePem);
			const res = verifyNshHotManifest(rawManifest, sigBase64, {
				highWaterSeq: 0,
				shellVersion: "0.40.1",
				publicKeys: { v1: publicPem },
			});
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.code).toBe("invalid-manifest");
		}
	});
});

describe("hardening env allowlist for DRONE_ACTIVE_HOT_SLOT and windows-portable", () => {
	it("preserves valid DRONE_ACTIVE_HOT_SLOT and windows-portable in packaged mode and strips invalid values", async ({
		onTestFinished,
	}) => {
		const { dir, entryPath } = await createFakePackagedBundle();
		onTestFinished(() => rm(dir, { recursive: true, force: true }));

		const validEnv: NodeJS.ProcessEnv = {
			USERPROFILE: "C:\\Users\\Researcher",
			SystemRoot: "C:\\Windows",
			DRONE_SHELL_VERSION: "0.40.1",
			DRONE_INSTALL_METHOD: "windows-portable",
			DRONE_ACTIVE_HOT_SLOT: "0.40.2-a1b2c3d4",
			POISON: "1",
		};
		assertSecureNodeRuntime({
			mode: "packaged",
			bundleDir: dir,
			platform: "win32",
			env: validEnv,
			entry: entryPath,
			execArgv: ["--disable-sigusr1"],
		});
		expect(validEnv.DRONE_INSTALL_METHOD).toBe("windows-portable");
		expect(validEnv.DRONE_ACTIVE_HOT_SLOT).toBe("0.40.2-a1b2c3d4");
		expect(validEnv.DRONE_SHELL_VERSION).toBe("0.40.1");
		expect(validEnv.POISON).toBeUndefined();

		for (const badSlot of ["..", ".", "../evil", "slot/1", "slot\\1", "foo..bar", "slot space"]) {
			const env: NodeJS.ProcessEnv = {
				HOME: "/home/researcher",
				DRONE_INSTALL_METHOD: "unknown-method",
				DRONE_ACTIVE_HOT_SLOT: badSlot,
			};
			assertSecureNodeRuntime({
				mode: "packaged",
				bundleDir: dir,
				platform: "darwin",
				env,
				entry: entryPath,
				execArgv: ["--disable-sigusr1"],
			});
			expect(env.DRONE_ACTIVE_HOT_SLOT).toBeUndefined();
			expect(env.DRONE_INSTALL_METHOD).toBeUndefined();
		}
	});

	it("preserves valid DRONE_ACTIVE_HOT_SLOT and windows-portable in development mode", () => {
		const entry = fileURLToPath(new URL("../cli.ts", import.meta.url));
		const preloadUrl = new URL("../../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url);
		const env: NodeJS.ProcessEnv = {
			HOME: "/home/researcher",
			DRONE_INSTALL_METHOD: "windows-portable",
			DRONE_ACTIVE_HOT_SLOT: "0.40.2-deadbeef",
		};
		assertSecureNodeRuntime({
			mode: "development",
			platform: "darwin",
			env,
			entry,
			execArgv: ["--disable-sigusr1", "--import", preloadUrl.href],
		});
		expect(env.DRONE_INSTALL_METHOD).toBe("windows-portable");
		expect(env.DRONE_ACTIVE_HOT_SLOT).toBe("0.40.2-deadbeef");
	});
});
