import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import type { NshHotManifest } from "../nsh-updater-crypto";
import { DRONE_APP_ID, readEmbeddedShellBuildNumber, resolveNshPkgNextPath } from "../nsh-updater-nshpkg";
import { defaultHotSlotsState, readHotSlotsState, writeHotSlotsStateAtomic } from "../nsh-updater-slots";
import { readRunningSlotInfo, resolveStagedSlotInfo, syncBootedSlotState } from "../nsh-updater-staged";
import type { NshHostContext, UpdateCheckResult } from "../types";
import { createUpdateHandlers, startBackgroundUpdateScheduler } from "./updates";
import { enrichCheckWithChangelog, notesSince } from "./updates-changelog";
import { buildUpdateStatus, isHotUpdateEligible } from "./updates-env";
import { deriveLifecycleStage } from "./updates-policy";
import { buildUpdateStateChangedEvent } from "./updates-scheduler";

const makeTempDir = (p: string) => realpathSync.native(mkdtempSync(join(tmpdir(), p)));
const makeCtx = (agentDir: string) =>
	({ agentDir, emitEvent: () => undefined, backend: {} }) as unknown as NshHostContext;
const entry = (version: string, notesZh: string, notesEn: string, seq?: number) => ({
	version,
	...(seq !== undefined ? { seq } : {}),
	publishedAt: "2026-12-28T00:00:00Z",
	notesZh,
	notesEn,
});

function writeUpdaterConfig(uiDir: string, build: number): void {
	mkdirSync(join(uiDir, "assets"), { recursive: true });
	writeFileSync(
		join(uiDir, "assets", "nsh-updater.json"),
		JSON.stringify({ id: DRONE_APP_ID, build, packages: { roots: ["root-key-1"] } }),
		"utf8",
	);
}

function makeSignedManifest(manifest: NshHotManifest) {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const raw = Buffer.from(JSON.stringify(manifest), "utf8");
	return {
		raw,
		sig: sign(null, raw, privateKey).toString("base64"),
		pubPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
	};
}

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

it("I660-1: cold-shell boot v0.45.0 invalidates stale 0.43.0 activeSlot, removes stale next.nshpkg, and never prompts rollback", ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-cold-boot-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const slotsDir = join(tmp, "hot-slots");
	const uiDir = join(tmp, "ui");
	writeUpdaterConfig(uiDir, 1798390174);

	const platform = process.platform;
	const env: NodeJS.ProcessEnv = {
		HOME: tmp,
		APPDATA: tmp,
		DRONE_SHELL_VERSION: "0.45.0",
		DRONE_UPDATE_STATE_DIR: slotsDir,
		DRONE_NSH_UI_DIR: uiDir,
	};
	const nextPkgPath = resolveNshPkgNextPath(env, platform);
	expect(nextPkgPath).toBeTruthy();
	if (!nextPkgPath) throw new Error("Expected resolved next.nshpkg path");
	mkdirSync(dirname(nextPkgPath), { recursive: true });
	const pkgBytes = Buffer.from("stale-0.43.0-nshpkg");
	writeFileSync(nextPkgPath, pkgBytes);
	const pkgStat = statSync(nextPkgPath);
	const staleState = makeStale043State({
		previousSlot: "0.43.0-seq1798380000-11111111",
		stagedNshPkgPath: nextPkgPath,
		stagedNshPkgSha256: createHash("sha256").update(pkgBytes).digest("hex"),
		stagedNshPkgIdentity: { dev: pkgStat.dev, ino: pkgStat.ino },
		lastCheckResult: makeCheckResult({ currentVersion: "0.43.0", latestVersion: "0.45.0" }),
	});
	writeHotSlotsStateAtomic(slotsDir, staleState);
	const preRunning = readRunningSlotInfo(slotsDir, "0.45.0", staleState, env, platform);
	expect(preRunning.runningSeq).toBe(1798390174);
	expect(resolveStagedSlotInfo(staleState, preRunning, "0.45.0").stagedSlot).toBeNull();
	expect(buildUpdateStatus("0.45.0", staleState, env, platform, { slotsDir })).toMatchObject({
		stagedSlot: null,
		stagedVersion: null,
		restartRecommended: false,
		stage: "idle",
	});

	const ctx = makeCtx(tmp);
	const sched = startBackgroundUpdateScheduler(ctx, {
		env,
		platform,
		autoUpdateInitialDelayMs: 60_000,
	});
	onTestFinished(() => sched.stop());
	expect(readHotSlotsState(slotsDir)).toMatchObject({
		activeSlot: null,
		activeVersion: null,
		activeSeq: 0,
		previousSlot: null,
		rollingHighWaterSeq: 1798390174,
		lastCheckResult: { shellUpgradeRequired: false, homebrewUpgradeAvailable: false, updateAvailable: false },
	});
	expect(existsSync(nextPkgPath)).toBe(false);
	const handlers = createUpdateHandlers(ctx, { env, platform });
	expect(handlers["updates.status"]?.()).toMatchObject({
		stagedSlot: null,
		stagedVersion: null,
		stage: "idle",
	});
});

it("I660-2: cold shell v0.45.0 reads embedded buildNumber and skips redundant same-seq or same-entrySha256 rolling hot update", ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-build-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const uiDir = join(tmp, "ui");
	writeUpdaterConfig(uiDir, 1798390174);
	expect(readEmbeddedShellBuildNumber({ DRONE_NSH_UI_DIR: uiDir }, process.platform)).toBe(1798390174);

	const state = defaultHotSlotsState({ channel: "rolling", rollingHighWaterSeq: 1798384309 });
	const rt = { runningVersion: "0.45.0", shellBuildNumber: 1798390174, runningHostSha256: "A".repeat(64) };
	expect(
		isHotUpdateEligible(makeManifest({ seq: 1798390174 }), "0.45.0", "0.45.0", state, "rolling", rt),
	).toBe(false);
	const sameSha = makeManifest({
		seq: 1798390999,
		entrySha256: "a".repeat(64),
		uiPackage: {
			filename: "drone-ui-bundle-0.45.0-seq1798390174.nshpkg",
			sha256: "c".repeat(64),
			bytes: 512,
			build: 1798390174,
		},
	});
	expect(isHotUpdateEligible(sameSha, "0.45.0", "0.45.0", state, "rolling", rt)).toBe(false);
	const newer = makeManifest({ seq: 1798391200, entrySha256: "d".repeat(64) });
	expect(isHotUpdateEligible(newer, "0.45.0", "0.45.0", state, "rolling", rt)).toBe(true);
});

it("I660-3: cold-shell upgrade v0.45.0 takes priority over stale background-staged v0.43.0 slot and clears unbooted staging", async ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-cold-prio-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const slotsDir = join(tmp, "hot-slots");
	const initialState = makeStale043State({ stagedByBackground: true, stagedNotesZh: "旧热更说明" });
	writeHotSlotsStateAtomic(slotsDir, initialState);

	const { raw, sig, pubPem } = makeSignedManifest(
		makeManifest({ version: "0.45.0", minShellVersion: "0.45.0", seq: 1798390174 }),
	);
	const env: NodeJS.ProcessEnv = {
		DRONE_SHELL_VERSION: "0.43.0",
		DRONE_UPDATE_STATE_DIR: slotsDir,
		DRONE_UPDATE_BASE_URL: "http://127.0.0.1:41999",
		DRONE_UPDATE_PUBLIC_KEY_PEM: pubPem,
	};
	const fetchImpl = async (url: string): Promise<Response> => {
		if (url.endsWith("/nsh-core-manifest.json")) return new Response(raw, { status: 200 });
		if (url.endsWith("/nsh-core-manifest.sig")) return new Response(sig, { status: 200 });
		if (url.endsWith("/hot-changelog.json"))
			return new Response(JSON.stringify({ entries: [] }), { status: 200 });
		return new Response("not found", { status: 404 });
	};
	const handlers = createUpdateHandlers(makeCtx(tmp), { env, platform: "darwin", fetchImpl });
	const checkRes = await (handlers["updates.check"]?.() as Promise<UpdateCheckResult>);
	expect(checkRes.shellUpgradeRequired).toBe(true);

	const afterState = readHotSlotsState(slotsDir);
	expect(afterState).toMatchObject({ activeSlot: null, stagedByBackground: false });
	expect(handlers["updates.status"]?.()).toMatchObject({ stage: "cold-update-available", stagedSlot: null });
	expect(
		deriveLifecycleStage(
			{ ...initialState, lastCheckResult: afterState.lastCheckResult },
			"rolling",
			true,
			"0.43.0",
			"0.43.0",
		),
	).toBe("cold-update-available");
});

it("I660-4: empty stagedNotesZh never shadows non-empty lastCheck notesZh or releaseNotes", () => {
	const state = defaultHotSlotsState({
		channel: "rolling",
		activeVersion: "0.45.0",
		activeSlot: "0.45.0-seq1798390500-12345678",
		activeSeq: 1798390500,
		stagedNotesZh: "",
		stagedNotesEn: "   ",
		lastCheckResult: makeCheckResult({
			currentVersion: "0.45.0",
			latestVersion: "0.45.0",
			hotUpdateAvailable: true,
			homebrewUpgradeAvailable: false,
			shellUpgradeRequired: false,
			releaseNotes: "Fallback release notes",
			notesZh: "### 更新亮点\n- 修复回退弹窗",
			notesEn: "### Highlights\n- Fixed rollback modal",
			latestSeq: 1798390500,
		}),
	});
	const snap = buildUpdateStatus("0.45.0", state, {}, "darwin");
	expect(snap).toMatchObject({
		notesZh: "### 更新亮点\n- 修复回退弹窗",
		notesEn: "### Highlights\n- Fixed rollback modal",
		changelogMarkdown: "### 更新亮点\n- 修复回退弹窗",
	});
	const ev = buildUpdateStateChangedEvent({
		stage: "ready",
		snapshot: { ...snap, notesZh: "", notesEn: "", changelogMarkdown: "" },
		activeSessionsCount: 0,
		notify: true,
	});
	expect(ev).toMatchObject({
		notesZh: "### 更新亮点\n- 修复回退弹窗",
		notesEn: "### Highlights\n- Fixed rollback modal",
		changelogMarkdown: "### 更新亮点\n- 修复回退弹窗",
	});
});

it("I660-5: rolling cross-cold-shell upgrade merges release-notes.json on top, denoises placeholders, and filters versions below fromVersion", async ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-changelog-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));

	const rollingDoc = {
		entries: [
			entry("0.45.0", "### 问题修复\n- 修复滚动热更", "### Fixes\n- Fix rolling hot update", 1798390200),
			entry(
				"0.45.0",
				"常规稳定性维护与底层依赖优化",
				"Routine stability improvements and maintenance",
				1798390174,
			),
			entry("0.44.0", "- 旧 0.44 推送", "- Old 0.44 push", 1798386000),
			entry("0.42.0", "- 更早 0.42 推送", "- Earlier 0.42 push", 1798380000),
		],
	};
	const stableDoc = {
		entries: [
			entry("0.45.0", "### 能力增强\n- 原生桌面大升级", "### Enhancements\n- Native desktop upgrade"),
			entry("0.44.0", "### 能力增强\n- 0.44 核心特性", "### Enhancements\n- 0.44 features"),
			entry("0.43.0", "- 0.43 已安装", "- 0.43 installed"),
		],
	};
	expect(
		notesSince(rollingDoc.entries, "0.43.0", 0, "0.45.0", 1798390200, "rolling", "zh").entries.map(
			(e) => e.version,
		),
	).not.toContain("0.42.0");

	const fetchImpl = async (url: string): Promise<Response> => {
		if (url.endsWith("/hot-changelog.json")) return new Response(JSON.stringify(rollingDoc), { status: 200 });
		if (url.endsWith("/release-notes.json")) return new Response(JSON.stringify(stableDoc), { status: 200 });
		return new Response("not found", { status: 404 });
	};
	const enriched = await enrichCheckWithChangelog({
		baseResult: makeCheckResult({ latestSeq: 1798390200 }),
		slotsDir: tmp,
		shellVersion: "0.43.0",
		state: defaultHotSlotsState({ channel: "rolling" }),
		channel: "rolling",
		env: {},
		platform: "darwin",
		fetchImpl,
		releaseNotes: "",
		toSeq: 1798390200,
	});
	expect(enriched.changelogEntries?.map((e) => `${e.version}:${e.seq ?? "stable"}`)).toEqual([
		"0.45.0:stable",
		"0.44.0:stable",
		"0.45.0:1798390200",
	]);
	expect(enriched.notesZh).toContain("原生桌面大升级");
	expect(enriched.notesZh).toContain("修复滚动热更");
	expect(enriched.notesZh).not.toContain("常规稳定性维护与底层依赖优化");
	expect(enriched.notesZh).not.toContain("更早 0.42 推送");
	expect(enriched.notesEn).toContain("Native desktop upgrade");
});

it("I660-6: updates.upgradeHomebrew clears stale activeSlot below newly installed shell version", async ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-i660-brew-");
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const slotsDir = join(tmp, "hot-slots");
	const fakeBrew = join(tmp, "brew");
	writeFileSync(fakeBrew, "#!/bin/sh\n", "utf8");
	writeHotSlotsStateAtomic(slotsDir, makeStale043State({ lastCheckResult: makeCheckResult() }));

	const env: NodeJS.ProcessEnv = {
		DRONE_SHELL_VERSION: "0.43.0",
		DRONE_INSTALL_METHOD: "homebrew-cask",
		DRONE_HOMEBREW_TEST_BIN: fakeBrew,
		DRONE_UPDATE_STATE_DIR: slotsDir,
	};
	const execFileImpl = async (_file: string, args: readonly string[]) =>
		args[0] === "list" ? { stdout: "drone 0.45.0\n", stderr: "" } : { stdout: "ok\n", stderr: "" };
	const handlers = createUpdateHandlers(makeCtx(tmp), { env, platform: "darwin", execFileImpl });
	const res = await (handlers["updates.upgradeHomebrew"]?.() as Promise<{
		ok: boolean;
		installedVersion?: string;
	}>);
	expect(res).toMatchObject({ ok: true, installedVersion: "0.45.0" });

	const persisted = readHotSlotsState(slotsDir);
	expect(persisted).toMatchObject({
		activeSlot: null,
		activeVersion: null,
		activeSeq: 0,
		previousSlot: null,
	});
	expect(persisted.lastCheckResult).toMatchObject({
		homebrewUpgradeAvailable: false,
		shellUpgradeRequired: false,
		updateAvailable: false,
	});
	expect(syncBootedSlotState(persisted, { DRONE_SHELL_VERSION: "0.45.0" }, "0.45.0", "darwin").changed).toBe(
		false,
	);
	expect(buildUpdateStatus("0.45.0", persisted, { DRONE_SHELL_VERSION: "0.45.0" }, "darwin")).toMatchObject({
		stage: "idle",
		stagedSlot: null,
	});
});
