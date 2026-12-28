import { createHash } from "node:crypto";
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
import { expect, it } from "vitest";
import type { NshHotManifest } from "../nsh-updater-crypto";
import {
	DRONE_APP_ID,
	NEXT_NSHPKG_FILENAME,
	readEmbeddedShellBuildNumber,
	removeStagedUiNshPackage,
	resolveNshPkgNextPath,
	UPDATES_SUBDIR,
} from "../nsh-updater-nshpkg";
import { defaultHotSlotsState } from "../nsh-updater-slots";
import { syncBootedSlotState } from "../nsh-updater-staged";
import type { UpdateCheckResult } from "../types";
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
	const envWithHome: NodeJS.ProcessEnv = { HOME: join(tmp, "home"), DRONE_SHELL_VERSION: "0.45.0" };
	syncBootedSlotState(
		makeStale043State({
			stagedNshPkgPath: victim,
			stagedNshPkgSha256: sha(victimBytes),
			stagedNshPkgIdentity: { dev: victimStat.dev, ino: victimStat.ino },
		}),
		envWithHome,
		"0.45.0",
		"darwin",
	);
	expect(existsSync(victim)).toBe(true);

	const appPkg = join(tmp, "Drone.app", "Contents", DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	mkdirSync(dirname(appPkg), { recursive: true });
	writeFileSync(appPkg, victimBytes);
	const appStat = statSync(appPkg);
	removeStagedUiNshPackage(appPkg, sha(victimBytes), { dev: appStat.dev, ino: appStat.ino });
	expect(existsSync(appPkg)).toBe(true);

	const otherPkg = join(tmp, "other", DRONE_APP_ID, UPDATES_SUBDIR, NEXT_NSHPKG_FILENAME);
	mkdirSync(dirname(otherPkg), { recursive: true });
	writeFileSync(otherPkg, victimBytes);
	const otherStat = statSync(otherPkg);
	syncBootedSlotState(
		makeStale043State({
			stagedNshPkgPath: otherPkg,
			stagedNshPkgSha256: sha(victimBytes),
			stagedNshPkgIdentity: { dev: otherStat.dev, ino: otherStat.ino },
		}),
		envWithHome,
		"0.45.0",
		"darwin",
	);
	expect(existsSync(otherPkg)).toBe(true);

	if (process.platform !== "win32") {
		const outsideTarget = join(tmp, "outside", DRONE_APP_ID, UPDATES_SUBDIR);
		mkdirSync(outsideTarget, { recursive: true });
		const decoyPkg = join(outsideTarget, NEXT_NSHPKG_FILENAME);
		writeFileSync(decoyPkg, victimBytes);
		const decoyStat = statSync(decoyPkg);
		const homeAppSupport = join(tmp, "home", "Library", "Application Support");
		mkdirSync(homeAppSupport, { recursive: true });
		symlinkSync(join(tmp, "outside", DRONE_APP_ID), join(homeAppSupport, DRONE_APP_ID));
		const symPath = resolveNshPkgNextPath(envWithHome, "darwin") ?? "";
		syncBootedSlotState(
			makeStale043State({
				stagedNshPkgPath: symPath,
				stagedNshPkgSha256: sha(victimBytes),
				stagedNshPkgIdentity: { dev: decoyStat.dev, ino: decoyStat.ino },
			}),
			envWithHome,
			"0.45.0",
			"darwin",
		);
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
		expect(readEmbeddedShellBuildNumber({ DRONE_NSH_UI_DIR: badUi }, "darwin")).toBe(0);
	}
	if (process.platform !== "win32") {
		const validCfg = join(tmp, "valid-updater.json");
		writeFileSync(validCfg, JSON.stringify({ id: DRONE_APP_ID, build: 42 }), "utf8");
		rmSync(cfgPath);
		symlinkSync(validCfg, cfgPath);
		expect(readEmbeddedShellBuildNumber({ DRONE_NSH_UI_DIR: badUi }, "darwin")).toBe(0);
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
