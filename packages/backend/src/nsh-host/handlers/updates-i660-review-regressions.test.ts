import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { assertSecureNodeRuntime } from "../hardening";
import type { NshHotManifest } from "../nsh-updater-crypto";
import {
	DRONE_APP_ID,
	NEXT_NSHPKG_FILENAME,
	readEmbeddedShellBuildNumber,
	removeStagedUiNshPackage,
	resolveNshPkgNextPath,
	UPDATES_SUBDIR,
} from "../nsh-updater-nshpkg";
import { defaultHotSlotsState, writeHotSlotsStateAtomic } from "../nsh-updater-slots";
import { syncBootedSlotState } from "../nsh-updater-staged";
import type { NshHostContext, UpdateCheckResult } from "../types";
import { createUpdateHandlers } from "./updates";
import { enrichCheckWithChangelog } from "./updates-changelog";
import { buildUpdateStatus, isHotUpdateEligible } from "./updates-env";
import { buildUpdateStateChangedEvent } from "./updates-scheduler";

const makeTempDir = (p: string) => realpathSync.native(mkdtempSync(join(tmpdir(), p)));
const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

const makeManifest = (overrides: Partial<NshHotManifest> = {}): NshHotManifest => ({
	schemaVersion: 1,
	version: "0.45.0",
	seq: 1798390174,
	keyId: "v1",
	publishedAt: "2026-12-28T00:00:00Z",
	minShellVersion: "0.45.0",
	channel: "rolling",
	entry: "nsh-host.mjs",
	entrySha256: "a".repeat(64),
	bundle: { filename: "drone-nsh-core-0.45.0-seq1798390174.tgz", sha256: "b".repeat(64), bytes: 1024 },
	notes: "Rolling update",
	...overrides,
});

const makeCheckResult = (overrides: Partial<UpdateCheckResult> = {}): UpdateCheckResult => ({
	currentVersion: "0.43.0",
	latestVersion: "0.45.0",
	updateAvailable: true,
	hotUpdateAvailable: false,
	homebrewUpgradeAvailable: true,
	shellUpgradeRequired: true,
	installMethod: "homebrew-cask",
	releaseNotes: "",
	assetBytes: null,
	verified: true,
	checkedAt: "2026-12-28T00:00:00Z",
	channel: "rolling",
	...overrides,
});

const makeStale043State = (overrides: Parameters<typeof defaultHotSlotsState>[0] = {}) =>
	defaultHotSlotsState({
		channel: "rolling",
		activeVersion: "0.43.0",
		activeSlot: "0.43.0-seq1798384309-deadbeef",
		activeSeq: 1798384309,
		rollingHighWaterSeq: 1798384309,
		lastBootedSlot: "0.43.0-seq1798384309-deadbeef",
		...overrides,
	});

it("I660-7a: enforces path confinement and symlink rejection for staged next.nshpkg removal", ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-sec-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));

	const victim = join(tmp, "victim.txt");
	const victimBytes = Buffer.from("do-not-delete");
	writeFileSync(victim, victimBytes);
	const victimStat = statSync(victim);
	const platform = process.platform;
	const homeDir = join(tmp, "home");
	const envWithHome: NodeJS.ProcessEnv = { HOME: homeDir, APPDATA: homeDir, DRONE_SHELL_VERSION: "0.45.0" };
	const tryClean = (stagedNshPkgPath: string, st: { dev: number; ino: number }) =>
		syncBootedSlotState(
			makeStale043State({ stagedNshPkgPath, stagedNshPkgSha256: sha(victimBytes), stagedNshPkgIdentity: st }),
			envWithHome,
			"0.45.0",
			platform,
		);
	tryClean(victim, victimStat);
	expect(existsSync(victim)).toBe(true);

	const appPkg = join(tmp, "Drone.app", "Contents", DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	mkdirSync(dirname(appPkg), { recursive: true });
	writeFileSync(appPkg, victimBytes);
	const appStat = statSync(appPkg);
	removeStagedUiNshPackage(appPkg, sha(victimBytes), { dev: appStat.dev, ino: appStat.ino }, { platform });
	expect(existsSync(appPkg)).toBe(true);

	const otherPkg = join(tmp, "other", DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	mkdirSync(dirname(otherPkg), { recursive: true });
	writeFileSync(otherPkg, victimBytes);
	tryClean(otherPkg, statSync(otherPkg));
	expect(existsSync(otherPkg)).toBe(true);

	if (process.platform !== "win32") {
		const outsideTarget = join(tmp, "outside", DRONE_APP_ID, UPDATES_SUBDIR);
		mkdirSync(outsideTarget, { recursive: true });
		const decoyPkg = join(outsideTarget, NEXT_NSHPKG_FILENAME);
		writeFileSync(decoyPkg, victimBytes);
		const homeAppSupport = join(homeDir, "Library", "Application Support");
		mkdirSync(homeAppSupport, { recursive: true });
		symlinkSync(join(tmp, "outside", DRONE_APP_ID), join(homeAppSupport, DRONE_APP_ID));
		tryClean(resolveNshPkgNextPath(envWithHome, platform) ?? "", statSync(decoyPkg));
		expect(existsSync(decoyPkg)).toBe(true);
	}
});

it("I660-7b: readEmbeddedShellBuildNumber safely returns 0 on invalid JSON, bad build values, wrong id, or symlinks", ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-buildnum-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const badUi = join(tmp, "bad-ui");
	mkdirSync(join(badUi, "assets"), { recursive: true });
	const cfgPath = join(badUi, "assets", "nsh-updater.json");
	for (const payload of [
		"{corrupt",
		JSON.stringify({ id: "wrong.id", build: 123 }),
		JSON.stringify({ id: DRONE_APP_ID, build: 0 }),
		JSON.stringify({ id: DRONE_APP_ID, build: -5 }),
		JSON.stringify({ id: DRONE_APP_ID, build: 1.5 }),
		JSON.stringify({ id: DRONE_APP_ID, build: "1798390174" }),
		JSON.stringify({ id: DRONE_APP_ID, build: 0x1_0000_0000 }),
	]) {
		writeFileSync(cfgPath, payload, "utf8");
		expect(readEmbeddedShellBuildNumber({ DRONE_NSH_UI_DIR: badUi }, process.platform)).toBe(0);
	}
	if (process.platform !== "win32") {
		const validCfg = join(tmp, "valid-updater.json");
		writeFileSync(validCfg, JSON.stringify({ id: DRONE_APP_ID, build: 42 }), "utf8");
		rmSync(cfgPath);
		symlinkSync(validCfg, cfgPath);
		expect(readEmbeddedShellBuildNumber({ DRONE_NSH_UI_DIR: badUi }, process.platform)).toBe(0);
	}
});

it("I660-8: allows pure-UI hot updates (uiPackage or uiBundle) when host SHA matches and preserves active v0.45.0 hot slots", () => {
	const state = defaultHotSlotsState({ channel: "rolling", rollingHighWaterSeq: 1798390174 });
	const rt = { runningVersion: "0.45.0", shellBuildNumber: 1798390174, runningHostSha256: "a".repeat(64) };

	const uiPkgOnly = makeManifest({
		seq: 1798395000,
		entrySha256: "a".repeat(64),
		uiPackage: {
			filename: "drone-ui-bundle-0.45.0-seq1798395000.nshpkg",
			sha256: "c".repeat(64),
			bytes: 1024,
			build: 1798395000,
		},
	});
	expect(isHotUpdateEligible(uiPkgOnly, "0.45.0", "0.45.0", state, "rolling", rt)).toBe(true);

	const uiBundleOnly = makeManifest({
		seq: 1798395000,
		entrySha256: "a".repeat(64),
		uiBundle: {
			filename: "drone-ui-bundle-0.45.0-seq1798395000.tar.gz",
			sha256: "c".repeat(64),
			bytes: 1024,
			bundleSha256: "d".repeat(64),
		},
	});
	expect(isHotUpdateEligible(uiBundleOnly, "0.45.0", "0.45.0", state, "rolling", rt)).toBe(true);

	const hostOnlySameSha = makeManifest({ seq: 1798395000, entrySha256: "a".repeat(64) });
	expect(isHotUpdateEligible(hostOnlySameSha, "0.45.0", "0.45.0", state, "rolling", rt)).toBe(false);

	const activeSlot = "0.45.0-seq1798400000-abcd1234";
	const activeState = defaultHotSlotsState({
		channel: "rolling",
		activeSlot,
		activeVersion: "0.45.0",
		activeSeq: 1798400000,
		rollingHighWaterSeq: 1798400000,
	});
	const synced = syncBootedSlotState(
		activeState,
		{ DRONE_ACTIVE_HOT_SLOT: activeSlot, DRONE_SHELL_VERSION: "0.45.0" },
		"0.45.0",
		"darwin",
	);
	expect(synced.state).toMatchObject({ activeSlot, activeVersion: "0.45.0", activeSeq: 1798400000 });
});

it("I660-9: state-changed event carries latestVersion/latestSeq on cold-update-available and rolling changelog degrades gracefully when release-notes.json fails", async ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-ev-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));

	const snap = buildUpdateStatus(
		"0.43.0",
		makeStale043State({
			lastCheckResult: makeCheckResult({
				currentVersion: "0.43.0",
				latestVersion: "0.45.0",
				latestSeq: 1798390200,
				notesZh: "v0.45.0 说明",
			}),
		}),
		{},
		"darwin",
	);
	const ev = buildUpdateStateChangedEvent({
		stage: "cold-update-available",
		snapshot: snap,
		activeSessionsCount: 0,
		notify: true,
	});
	expect(ev).toMatchObject({ version: "0.45.0", seq: 1798390200, notesZh: "v0.45.0 说明" });

	const rollingDoc = {
		entries: [
			{
				version: "0.45.0",
				seq: 1798390200,
				publishedAt: "2026-12-28T00:00:00Z",
				notesZh: "- 滚动修复",
				notesEn: "- Rolling fix",
			},
		],
	};
	const degraded = await enrichCheckWithChangelog({
		baseResult: makeCheckResult({ latestSeq: 1798390200 }),
		slotsDir: tmp,
		shellVersion: "0.43.0",
		state: defaultHotSlotsState({ channel: "rolling" }),
		channel: "rolling",
		env: {},
		platform: "darwin",
		fetchImpl: async (url: string) => {
			if (url.endsWith("/hot-changelog.json"))
				return new Response(JSON.stringify(rollingDoc), { status: 200 });
			throw new Error("release-notes timeout");
		},
		releaseNotes: "Fallback manifest notes",
		toSeq: 1798390200,
	});
	expect(degraded.notesZh).toContain("滚动修复");
	expect(degraded.changelogEntries).toHaveLength(1);
});

it("I660-10: assertSecureNodeRuntime preserves valid 64-hex DRONE_NSH_HOST_SHA256 and strips invalid values", () => {
	const entry = fileURLToPath(new URL("../cli.ts", import.meta.url));
	const preloadUrl = new URL("../../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url);
	const validHex = "a1b2c3d4".repeat(8);
	const validEnv: NodeJS.ProcessEnv = { HOME: "/tmp", DRONE_NSH_HOST_SHA256: validHex };
	assertSecureNodeRuntime({
		mode: "development",
		platform: "darwin",
		env: validEnv,
		entry,
		execArgv: ["--disable-sigusr1", "--import", preloadUrl.href],
	});
	expect(validEnv.DRONE_NSH_HOST_SHA256).toBe(validHex);

	for (const bad of ["short", "z".repeat(64), `${validHex}\nPOISON=1`, ""]) {
		const badEnv: NodeJS.ProcessEnv = { HOME: "/tmp", DRONE_NSH_HOST_SHA256: bad };
		assertSecureNodeRuntime({
			mode: "development",
			platform: "darwin",
			env: badEnv,
			entry,
			execArgv: ["--disable-sigusr1", "--import", preloadUrl.href],
		});
		expect(badEnv.DRONE_NSH_HOST_SHA256).toBeUndefined();
	}
});

it("I660-11 & I660-12: ctx.hostEntrySha256 suppresses same-host rolling updates (3B) while allowing newer uiPackage (3C), and equal-seq rolling check (3A) stays clean verified without weakening rollback rejection", async ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-e2e-reg-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const slotsDir = join(tmp, "hot-slots");
	const uiDir = join(tmp, "ui");
	mkdirSync(join(uiDir, "assets"), { recursive: true });
	writeFileSync(
		join(uiDir, "assets", "nsh-updater.json"),
		JSON.stringify({ id: DRONE_APP_ID, build: 1798390174, packages: { roots: ["root-key-1"] } }),
		"utf8",
	);
	writeHotSlotsStateAtomic(
		slotsDir,
		defaultHotSlotsState({ channel: "rolling", rollingHighWaterSeq: 1798390174 }),
	);
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const runCheck = async (manifest: NshHotManifest) => {
		const raw = Buffer.from(JSON.stringify(manifest), "utf8");
		const sig = sign(null, raw, privateKey).toString("base64");
		const env: NodeJS.ProcessEnv = {
			HOME: tmp,
			APPDATA: tmp,
			DRONE_SHELL_VERSION: "0.45.0",
			DRONE_UPDATE_STATE_DIR: slotsDir,
			DRONE_NSH_UI_DIR: uiDir,
			DRONE_UPDATE_BASE_URL: "http://127.0.0.1:41998",
			DRONE_UPDATE_PUBLIC_KEY_PEM: pubPem,
		};
		const ctx = {
			agentDir: tmp,
			emitEvent: () => undefined,
			backend: {},
			hostEntrySha256: "a".repeat(64),
		} as unknown as NshHostContext;
		const fetchImpl = async (url: string): Promise<Response> => {
			if (url.endsWith("/nsh-core-manifest.json")) return new Response(raw, { status: 200 });
			if (url.endsWith("/nsh-core-manifest.sig")) return new Response(sig, { status: 200 });
			if (url.endsWith("/hot-changelog.json"))
				return new Response(JSON.stringify({ entries: [] }), { status: 200 });
			return new Response("not found", { status: 404 });
		};
		const handlers = createUpdateHandlers(ctx, { env, platform: process.platform, fetchImpl });
		return (await handlers["updates.check"]?.()) as UpdateCheckResult;
	};

	// 3A: equal seq -> verified: true, updateAvailable: false, no warning reason
	const eqRes = await runCheck(makeManifest({ seq: 1798390174, entrySha256: "d".repeat(64) }));
	expect(eqRes).toMatchObject({ verified: true, updateAvailable: false, hotUpdateAvailable: false });
	expect(eqRes.reason).toBeUndefined();

	// Rollback: strictly lower seq -> verified: false with highWaterSeq rejection reason
	const rbRes = await runCheck(makeManifest({ seq: 1798390100, entrySha256: "d".repeat(64) }));
	expect(rbRes.verified).toBe(false);
	expect(rbRes.reason).toContain("highWaterSeq");

	// 3B: newer seq + same hostEntrySha256 (no newer uiPackage) -> suppressed via ctx.hostEntrySha256
	const sameHost = await runCheck(makeManifest({ seq: 1798390999, entrySha256: "a".repeat(64) }));
	expect(sameHost).toMatchObject({ verified: true, updateAvailable: false, hotUpdateAvailable: false });

	// 3C: newer seq + same hostEntrySha256 + newer uiPackage.build -> allowed
	const newerUi = await runCheck(
		makeManifest({
			seq: 1798391200,
			entrySha256: "a".repeat(64),
			uiPackage: {
				filename: "drone-ui-bundle-0.45.0-seq1798391200.nshpkg",
				sha256: "c".repeat(64),
				bytes: 512,
				build: 1798391200,
			},
		}),
	);
	expect(newerUi).toMatchObject({ verified: true, updateAvailable: true, hotUpdateAvailable: true });
});
