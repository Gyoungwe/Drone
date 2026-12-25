import { createHash, sign } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import type { UpdateStatusSnapshot } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it } from "vitest";
import { makeSingleFileTarGz, makeTestKeyPair } from "../../../test/helpers/updates-test-helpers";
import { applyUiNshPackageUpdate } from "../nsh-updater-nshpkg";
import {
	applyHotUpdateToSlot,
	readHotSlotsState,
	readHotSlotsStateWithStatus,
	resolveHotSlotsDir,
	rollbackHotSlot,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import { applyUiHotUpdate } from "../nsh-updater-ui";
import type { NshHostContext } from "../types";
import { createUpdateHandlers, startBackgroundUpdateScheduler } from "./updates";
import { sanitizeChangelogMarkdown } from "./updates-changelog";
import type { EvaluatedCheck } from "./updates-hot";
import {
	captureInterruptedSessionsSnapshot,
	readInterruptedOnRestartSnapshot,
	resolveInterruptedOnRestartPath,
} from "./updates-interrupted";
import {
	persistPreferencesPatch,
	persistSkipVersion,
	shouldSkipWindowsLegacyUiBackground,
} from "./updates-scheduler";

function makeTarGzFiles(entries: ReadonlyArray<readonly [string, string]>): Buffer {
	const chunks: Buffer[] = [];
	for (const [relPath, content] of entries) {
		const data = Buffer.from(content, "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(relPath, 0, 100, "utf8");
		const octalSize = data.length.toString(8).padStart(11, "0");
		header.write(`0000644\x000000000\x000000000\x00${octalSize}\x0000000000000\x00`, 100, 48, "ascii");
		header.fill(0x20, 148, 156);
		header.write("0", 156, 1, "ascii");
		header.write("ustar\x0000", 257, 8, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\x00 `, 148, 8, "ascii");
		const padLen = data.length % 512 === 0 ? 0 : 512 - (data.length % 512);
		chunks.push(header, data, Buffer.alloc(padLen, 0));
	}
	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks));
}

function makeTempDir(prefix: string, onTestFinished: (fn: () => void) => void): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function signManifestWithUi(
	seq: number,
	coreTgz: Buffer,
	uiTgz: Buffer | null,
	uiText: string,
	privatePem: string,
) {
	const filename = `drone-nsh-core-0.43.0-seq${seq}.tgz`;
	const uiSha = uiTgz ? createHash("sha256").update(uiTgz).digest("hex") : "";
	const manifest = {
		schemaVersion: 1 as const,
		version: "0.43.0",
		seq,
		channel: "rolling" as const,
		commitSha: seq.toString(16).padStart(12, "0"),
		minShellVersion: "0.40.0",
		publishedAt: "2026-12-25T12:00:00.000Z",
		notes: `Rolling #${seq}`,
		keyId: "v1",
		bundle: {
			filename,
			bytes: coreTgz.byteLength,
			sha256: createHash("sha256").update(coreTgz).digest("hex"),
		},
		...(uiTgz
			? {
					uiBundle: {
						filename: `ui-${seq}.tgz`,
						sha256: uiSha,
						bytes: uiTgz.byteLength,
						bundleSha256: createHash("sha256").update(uiText).digest("hex"),
					},
				}
			: {}),
	};
	const rawManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	return { manifest, rawManifest, sigBase64: sign(null, rawManifest, privatePem).toString("base64") };
}

it("Opus P1-1: preserves booted UI-A backup across SA->SB->SC supersede and restores UI-A on rollback", ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-ui-sup-", onTestFinished);
	const slotsDir = resolve(tmp, "hot-slots");
	const uiDir = resolve(tmp, "live-ui");
	mkdirSync(uiDir, { recursive: true });
	writeFileSync(join(uiDir, "app.json"), '{"name":"drone"}\n', "utf8");
	writeFileSync(join(uiDir, "capabilities.json"), "{}\n", "utf8");
	writeFileSync(join(uiDir, "bundle.nshc"), "UI-A", "utf8");
	const { privatePem } = makeTestKeyPair();

	const tgzA = makeSingleFileTarGz("host/index.mjs", "export const seq = 10;\n");
	const pkgA = signManifestWithUi(10, tgzA, null, "", privatePem);
	expect(
		applyHotUpdateToSlot({
			slotsDir,
			slotId: "slot-A",
			manifest: pkgA.manifest,
			rawManifestBytes: pkgA.rawManifest,
			sigBase64: pkgA.sigBase64,
			tarballBytes: tgzA,
			selfCheck: () => ({ ok: true }),
		}).ok,
	).toBe(true);
	writeHotSlotsStateAtomic(slotsDir, { ...readHotSlotsState(slotsDir), lastBootedSlot: "slot-A" });

	for (const [seq, slotId, uiText] of [
		[11, "slot-B", "UI-B"],
		[12, "slot-C", "UI-C"],
	] as const) {
		const coreTgz = makeSingleFileTarGz("host/index.mjs", `export const seq = ${seq};\n`);
		const uiTgz = makeTarGzFiles([
			["app.json", '{"name":"drone"}\n'],
			["capabilities.json", "{}\n"],
			["bundle.nshc", uiText],
		]);
		const pkg = signManifestWithUi(seq, coreTgz, uiTgz, uiText, privatePem);
		if (!pkg.manifest.uiBundle) throw new Error("expected uiBundle");
		const uiRes = applyUiHotUpdate({
			slotsDir,
			slotId,
			uiBundle: pkg.manifest.uiBundle,
			uiTarballBytes: uiTgz,
			env: { DRONE_NSH_UI_DIR: uiDir },
		});
		expect(uiRes.applied).toBe(true);
		const applied = applyHotUpdateToSlot({
			slotsDir,
			slotId,
			manifest: pkg.manifest,
			rawManifestBytes: pkg.rawManifest,
			sigBase64: pkg.sigBase64,
			tarballBytes: coreTgz,
			uiState: uiRes,
			runningSlot: "slot-A",
			isBackgroundStage: true,
			selfCheck: () => ({ ok: true }),
		});
		expect(applied.ok).toBe(true);
	}
	expect(readFileSync(join(uiDir, "bundle.nshc"), "utf8")).toBe("UI-C");
	expect(existsSync(join(slotsDir, "ui-backup", "slot-C"))).toBe(false);
	const rolled = rollbackHotSlot(slotsDir, { DRONE_NSH_UI_DIR: uiDir });
	expect(rolled?.activeSlot).toBe("slot-A");
	expect(readFileSync(join(uiDir, "bundle.nshc"), "utf8")).toBe("UI-A");
});

it("Neon P1-2 & Opus P2-5: embedded-shell supersede keeps previousSlot=null and rollback removes staged next.nshpkg", ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-nshpkg-rb-", onTestFinished);
	const slotsDir = resolve(tmp, "hot-slots");
	const { privatePem } = makeTestKeyPair();

	for (const [seq, slotId, bg] of [
		[21, "slot-A", true],
		[22, "slot-B", false],
	] as const) {
		const tgz = makeSingleFileTarGz("host/index.mjs", `export const seq = ${seq};\n`);
		const pkg = signManifestWithUi(seq, tgz, null, "", privatePem);
		expect(
			applyHotUpdateToSlot({
				slotsDir,
				slotId,
				manifest: pkg.manifest,
				rawManifestBytes: pkg.rawManifest,
				sigBase64: pkg.sigBase64,
				tarballBytes: tgz,
				runningSlot: null,
				isBackgroundStage: bg,
				selfCheck: () => ({ ok: true }),
			}).ok,
		).toBe(true);
	}
	expect(readHotSlotsState(slotsDir).previousSlot).toBeNull();
	expect(existsSync(join(slotsDir, "slots", "slot-A"))).toBe(false);

	// Stage a real next.nshpkg and confirm rollbackHotSlot removes it.
	const pkgBuf = Buffer.from("fake-nshpkg-payload", "utf8");
	const pkgSha = createHash("sha256").update(pkgBuf).digest("hex");
	const nextPath = join(tmp, "ai.drone.desktop", "updates", "next.nshpkg");
	const staged = applyUiNshPackageUpdate(
		{
			pkgBuffer: pkgBuf,
			expectedSha256: pkgSha,
			expectedBytes: pkgBuf.byteLength,
			targetNextPath: nextPath,
			baseDir: tmp,
		},
		process.platform,
	);
	writeHotSlotsStateAtomic(slotsDir, {
		...readHotSlotsState(slotsDir),
		previousSlot: "slot-B",
		activeSlot: "slot-C",
		stagedNshPkgPath: staged.targetPath,
		stagedNshPkgSha256: staged.sha256,
		stagedNshPkgIdentity: staged.stagedIdentity,
	});
	expect(existsSync(nextPath)).toBe(true);
	const rolled = rollbackHotSlot(slotsDir);
	expect(rolled?.activeSlot).toBe("slot-B");
	expect(existsSync(nextPath)).toBe(false);
});

it("Neon P1-1 & Opus P2-1: setChannel preempts an active background download without throwing UPDATE_IN_PROGRESS", async ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-preempt-", onTestFinished);
	const { publicPem, privatePem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "export const seq = 31;\n");
	const pkg = signManifestWithUi(31, tgz, null, "", privatePem);

	let enteredTarball: (() => void) | undefined;
	const tarballStarted = new Promise<void>((r) => {
		enteredTarball = r;
	});
	let sawAbort = false;
	const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
		if (url.endsWith("nsh-core-manifest.json")) return new Response(pkg.rawManifest, { status: 200 });
		if (url.endsWith("nsh-core-manifest.sig")) return new Response(`${pkg.sigBase64}\n`, { status: 200 });
		if (url.endsWith(".tgz")) {
			enteredTarball?.();
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array([1, 2]));
						init?.signal?.addEventListener("abort", () => {
							sawAbort = true;
							try {
								controller.error(new DOMException("Aborted", "AbortError"));
							} catch {
								// Already closed.
							}
						});
					},
				}),
				{ status: 200 },
			);
		}
		return new Response("not found", { status: 404 });
	};
	const env: NodeJS.ProcessEnv = {
		DRONE_UPDATE_BASE_URL: "http://127.0.0.1:43210",
		DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
		DRONE_SHELL_VERSION: "0.43.0",
	};
	const ctx: NshHostContext = {
		agentDir: tmp,
		defaultCwd: tmp,
		workspaceRoots: new Set([tmp]),
		backend: {},
		emitEvent: () => undefined,
	};
	const slotsDir = resolveHotSlotsDir(tmp, env);
	writeHotSlotsStateAtomic(slotsDir, { ...readHotSlotsState(slotsDir), channel: "rolling" });
	const handlers = createUpdateHandlers(ctx, { env, platform: "darwin", shellVersion: "0.43.0", fetchImpl });
	const sched = startBackgroundUpdateScheduler(ctx, {
		env,
		platform: "darwin",
		shellVersion: "0.43.0",
		fetchImpl,
		autoUpdateInitialDelayMs: 60_000,
	});
	onTestFinished(() => sched.stop());
	const bgRun = sched.runOnce();
	await tarballStarted;
	const switched = (await handlers["updates.setChannel"]?.("stable")) as UpdateStatusSnapshot;
	await bgRun;
	expect(sawAbort).toBe(true);
	expect(switched.channel).toBe("stable");
});

it("Neon P1-3 & Opus P2-3: shutdown preserves fresh update-restart snapshot, clears stale on idle, and enforces 24h TTL + sessionId", async ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-snap-life-", onTestFinished);
	let streaming = true;
	const ctx: NshHostContext = {
		agentDir: tmp,
		defaultCwd: tmp,
		workspaceRoots: new Set([tmp]),
		backend: {
			sessions: {
				listActiveSessionRuntime: () =>
					streaming ? [{ sessionId: "valid_1", streaming: true, compacting: false }] : [],
			} as unknown as NshHostContext["backend"]["sessions"],
		},
		emitEvent: () => undefined,
	};
	await captureInterruptedSessionsSnapshot(ctx, { reason: "update-restart", targetVersion: "0.44.0" });
	await captureInterruptedSessionsSnapshot(ctx, { reason: "shutdown" });
	const afterShutdown = readInterruptedOnRestartSnapshot(tmp);
	expect(afterShutdown).toMatchObject({ reason: "update-restart", targetVersion: "0.44.0" });

	// Expired 2020 snapshot with traversal sessionId is rejected and cleaned up.
	const snapPath = resolveInterruptedOnRestartPath(tmp);
	writeFileSync(
		snapPath,
		JSON.stringify({
			schemaVersion: 1,
			capturedAt: "2020-01-01T00:00:00.000Z",
			reason: "shutdown",
			sessions: [{ sessionId: "../../etc/passwd", streaming: true, compacting: false }],
		}),
		"utf8",
	);
	expect(readInterruptedOnRestartSnapshot(tmp)).toBeNull();
	expect(existsSync(snapPath)).toBe(false);

	// Clean idle shutdown clears any lingering stale snapshot.
	await captureInterruptedSessionsSnapshot(ctx, { reason: "shutdown" });
	expect(existsSync(snapPath)).toBe(true);
	streaming = false;
	await captureInterruptedSessionsSnapshot(ctx, { reason: "shutdown" });
	expect(existsSync(snapPath)).toBe(false);
});

it("Neon P2-1, Opus P2-2, Opus P3-1/2/3/4: Windows guard, O(n) changelog sanitizer, fail-closed RPC & corrupt state quarantine", ({
	onTestFinished,
}) => {
	const tmp = makeTempDir("drone-hardening-", onTestFinished);
	const slotsDir = resolve(tmp, "hot-slots");
	mkdirSync(slotsDir, { recursive: true });

	// De Morgan Windows guard: both missing uiPackage AND missing trust must skip background stage.
	const fakeCheck = (hasPkg: boolean) =>
		({
			manifest: {
				uiBundle: { filename: "ui.tgz", sha256: "a".repeat(64), bytes: 10, bundleSha256: "b".repeat(64) },
				...(hasPkg ? { uiPackage: { filename: "ui.nshpkg", sha256: "c".repeat(64), bytes: 10 } } : {}),
			},
		}) as unknown as EvaluatedCheck;
	expect(shouldSkipWindowsLegacyUiBackground(fakeCheck(false), {}, "win32")).toBe(true);
	expect(shouldSkipWindowsLegacyUiBackground(fakeCheck(true), {}, "win32")).toBe(true);
	expect(shouldSkipWindowsLegacyUiBackground(fakeCheck(false), {}, "darwin")).toBe(false);

	// Reference links & entity-encoded schemes stripped; 256 KiB hostile input completes < 50ms.
	const refXss = [
		"[click][x]",
		"[x]: &#106;avascript:alert(1)",
		"[y]: javascript&colon;alert(1)",
		"[ok]: https://github.com/Gyoungwe/Drone",
	].join("\n");
	const cleaned = sanitizeChangelogMarkdown(refXss);
	expect(cleaned).not.toContain("avascript");
	expect(cleaned).not.toContain("&colon;");
	expect(cleaned).toContain("https://github.com/Gyoungwe/Drone");

	const t0 = performance.now();
	sanitizeChangelogMarkdown(`${"<".repeat(250_000)}${"[".repeat(250_000)}]`);
	expect(performance.now() - t0).toBeLessThan(50);

	// Fail-closed RPC validation.
	expect(() => persistPreferencesPatch(slotsDir, { autoDownloadUpdates: true, extra: 1 })).toThrow(/Unknown/);
	expect(() => persistPreferencesPatch(slotsDir, Object.create(null))).toThrow(/plain object/);
	expect(() => persistSkipVersion(slotsDir, { clear: "true" })).toThrow(/boolean/);
	writeHotSlotsStateAtomic(slotsDir, {
		...readHotSlotsState(slotsDir),
		lastCheckResult: { latestVersion: "0.43.1", latestSeq: 10 } as never,
	});
	expect(() => persistSkipVersion(slotsDir, { version: "999.0.0" })).toThrow(/future version/);
	expect(() => persistSkipVersion(slotsDir, { seq: 999 })).toThrow(/future seq/);

	// Corrupt state.json is quarantined and disables autoDownloadUpdates.
	writeFileSync(join(slotsDir, "state.json"), "{corrupt json", "utf8");
	const loaded = readHotSlotsStateWithStatus(slotsDir);
	expect(loaded.corrupt).toBe(true);
	expect(loaded.state.autoDownloadUpdates).toBe(false);
	expect(readdirSync(slotsDir).some((f) => f.startsWith("state.json.corrupt-"))).toBe(true);
});
