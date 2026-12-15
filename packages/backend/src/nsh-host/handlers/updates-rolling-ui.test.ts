import { createHash, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import {
	NSH_HOT_MANIFEST_FILENAME,
	NSH_HOT_MANIFEST_SIG_FILENAME,
	verifyNshHotManifest,
} from "../nsh-updater-crypto";
import { DEFAULT_ROLLING_DOWNLOAD_BASE_URL } from "../nsh-updater-release";
import { readHotSlotsState } from "../nsh-updater-slots";
import type {
	AppRestartResult,
	HotUpdateApplyResult,
	NshHostContext,
	UpdateCheckResult,
	UpdateStatusSnapshot,
} from "../types";
import { createUpdateHandlers } from "./updates";
import { fetchRemoteHotBundle } from "./updates-env";
import { requestAppRestart, resolveMacosAppBundlePath, resolveWindowsExePath } from "./updates-restart";
import { makeSingleFileTarGz, makeTestKeyPair } from "./updates-test-helpers";

const TAR_BLOCK = 512;
const sha256 = (buf: Uint8Array | string) => createHash("sha256").update(buf).digest("hex");

function makeMultiFileTarGz(files: Record<string, string>): Buffer {
	const chunks: Buffer[] = [];
	for (const [relPath, content] of Object.entries(files)) {
		const data = Buffer.from(content, "utf8");
		const header = Buffer.alloc(TAR_BLOCK, 0);
		header.write(relPath, 0, 100, "utf8");
		const octalSize = data.length.toString(8).padStart(11, "0");
		header.write(`0000644\x000000000\x000000000\x00${octalSize}\x0000000000000\x00`, 100, 48, "ascii");
		header.fill(0x20, 148, 156);
		header.write("0", 156, 1, "ascii");
		header.write("ustar\x0000", 257, 8, "ascii");
		let sum = 0;
		for (let i = 0; i < TAR_BLOCK; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\x00 `, 148, 8, "ascii");
		const padLen = data.length % TAR_BLOCK === 0 ? 0 : TAR_BLOCK - (data.length % TAR_BLOCK);
		chunks.push(header, data, Buffer.alloc(padLen, 0));
	}
	chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0));
	return gzipSync(Buffer.concat(chunks));
}

function signRollingManifest(opts: {
	version: string;
	seq: number;
	minShellVersion?: string;
	commitSha?: string;
	coreTarball: Buffer;
	uiTarball?: Buffer;
	uiBundleSha256?: string;
	privateKeyPem: string;
	channel?: "stable" | "rolling";
}) {
	const coreName = `drone-nsh-core-${opts.version}-seq${opts.seq}.tgz`;
	const uiName = `drone-ui-bundle-${opts.version}-seq${opts.seq}.tar.gz`;
	const manifest = {
		schemaVersion: 1,
		version: opts.version,
		seq: opts.seq,
		keyId: "v1",
		publishedAt: "2026-12-15T12:00:00.000Z",
		minShellVersion: opts.minShellVersion ?? "0.40.0",
		channel: opts.channel ?? "rolling",
		...(opts.commitSha ? { commitSha: opts.commitSha } : {}),
		bundle: { filename: coreName, sha256: sha256(opts.coreTarball), bytes: opts.coreTarball.byteLength },
		...(opts.uiTarball && opts.uiBundleSha256
			? {
					uiBundle: {
						filename: uiName,
						sha256: sha256(opts.uiTarball),
						bytes: opts.uiTarball.byteLength,
						bundleSha256: opts.uiBundleSha256,
					},
				}
			: {}),
		notes: `Rolling seq ${opts.seq}`,
	};
	const rawManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const sigBase64 = sign(null, rawManifest, opts.privateKeyPem).toString("base64");
	return { coreName, uiName, rawManifest, sigBase64, manifest };
}

function makeUiTarGz(nshcText: string, appJson = '{"name":"Drone"}') {
	return makeMultiFileTarGz({ "bundle.nshc": nshcText, "app.json": appJson, "capabilities.json": "{}" });
}

async function startStaticLoopback(
	files: Map<string, Buffer>,
	onTestFinished: (fn: () => Promise<void>) => void,
): Promise<string> {
	const server = createServer((req, res) => {
		const payload = files.get(req.url ?? "");
		res.writeHead(payload ? 200 : 404);
		res.end(payload ?? "not found");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function makeHostCtx(workDir: string, agentDir = workDir): NshHostContext {
	return {
		backend: {},
		agentDir,
		defaultCwd: workDir,
		workspaceRoots: new Set([workDir]),
		emitEvent: () => undefined,
	};
}

it("verifies rolling manifest + uiBundle and rejects tampered bundleSha256, rollback seq, and incompatible shell", () => {
	const { privatePem, publicPem } = makeTestKeyPair();
	const coreTgz = makeSingleFileTarGz("nsh-host.mjs", "export const v = 1;\n");
	const uiNshc = "BYTECODE_V2";
	const pkg = signRollingManifest({
		version: "0.40.4",
		seq: 1_765_800_001,
		commitSha: "abcdef1234567",
		coreTarball: coreTgz,
		uiTarball: makeUiTarGz(uiNshc),
		uiBundleSha256: sha256(uiNshc),
		privateKeyPem: privatePem,
	});
	const ok = verifyNshHotManifest(pkg.rawManifest, pkg.sigBase64, {
		highWaterSeq: 1_765_800_000,
		shellVersion: "0.40.4",
		publicKeys: { v1: publicPem },
		expectedTarballBytes: coreTgz,
	});
	expect(ok.ok).toBe(true);
	if (ok.ok) {
		expect(ok.manifest.channel).toBe("rolling");
		expect(ok.manifest.commitSha).toBe("abcdef1234567");
		expect(ok.manifest.uiBundle?.bundleSha256).toBe(sha256(uiNshc));
	}

	const tampered = Buffer.from(pkg.rawManifest.toString("utf8").replace(sha256(uiNshc), "f".repeat(64)));
	expect(
		verifyNshHotManifest(tampered, pkg.sigBase64, {
			highWaterSeq: 0,
			shellVersion: "0.40.4",
			publicKeys: { v1: publicPem },
		}),
	).toMatchObject({ ok: false, code: "invalid-signature" });
	expect(
		verifyNshHotManifest(pkg.rawManifest, pkg.sigBase64, {
			highWaterSeq: 1_765_800_001,
			shellVersion: "0.40.4",
			publicKeys: { v1: publicPem },
		}),
	).toMatchObject({ ok: false, code: "rollback" });

	const highMin = signRollingManifest({
		version: "0.41.0",
		seq: 1_765_800_002,
		minShellVersion: "0.41.0",
		coreTarball: coreTgz,
		privateKeyPem: privatePem,
	});
	expect(
		verifyNshHotManifest(highMin.rawManifest, highMin.sigBase64, {
			highWaterSeq: 0,
			shellVersion: "0.40.4",
			publicKeys: { v1: publicPem },
		}),
	).toMatchObject({ ok: false, code: "shell-incompatible" });
});

it("fetches rolling channel from releases/download/hot-latest with zero api.github.com calls", async () => {
	const { privatePem } = makeTestKeyPair();
	const coreTgz = makeSingleFileTarGz("nsh-host.mjs", "ok");
	const uiNshc = "UI_BYTES";
	const pkg = signRollingManifest({
		version: "0.40.4",
		seq: 1_765_800_100,
		commitSha: "0123456789abcdef",
		coreTarball: coreTgz,
		uiTarball: makeUiTarGz(uiNshc),
		uiBundleSha256: sha256(uiNshc),
		privateKeyPem: privatePem,
	});
	const urls: string[] = [];
	const remote = await fetchRemoteHotBundle(
		{},
		async (url) => {
			urls.push(url);
			if (url === `${DEFAULT_ROLLING_DOWNLOAD_BASE_URL}/${NSH_HOT_MANIFEST_FILENAME}`) {
				return new Response(new Uint8Array(pkg.rawManifest), { status: 200 });
			}
			if (url === `${DEFAULT_ROLLING_DOWNLOAD_BASE_URL}/${NSH_HOT_MANIFEST_SIG_FILENAME}`) {
				return new Response(`${pkg.sigBase64}\n`, { status: 200 });
			}
			return new Response("not found", { status: 404 });
		},
		"rolling",
	);
	expect(urls.some((u) => u.includes("api.github.com"))).toBe(false);
	expect(remote.tarballUrl).toBe(`${DEFAULT_ROLLING_DOWNLOAD_BASE_URL}/${pkg.coreName}`);
	expect(remote.uiTarballUrl).toBe(`${DEFAULT_ROLLING_DOWNLOAD_BASE_URL}/${pkg.uiName}`);
});

async function setupRollingUiFixture(onTestFinished: (fn: () => Promise<void>) => void, withUiDir: boolean) {
	const workDir = await mkdtemp(join(tmpdir(), "drone-rolling-ui-e2e-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const slotsDir = join(workDir, "hot-slots");
	const uiDir = join(workDir, "Resources", "nsh");
	if (withUiDir) {
		await mkdir(uiDir, { recursive: true });
		await writeFile(join(uiDir, "bundle.nshc"), "ORIGINAL_UI_V1", "utf8");
		await writeFile(join(uiDir, "app.json"), '{"v":1}', "utf8");
		await writeFile(join(uiDir, "capabilities.json"), "{}", "utf8");
	}
	const { privatePem, publicPem } = makeTestKeyPair();
	const core1 = makeSingleFileTarGz("nsh-host.mjs", "export const seq = 1;\n");
	const ui1 = makeUiTarGz("HOT_UI_SEQ_1", '{"v":2}');
	const pkg1 = signRollingManifest({
		version: "0.40.4",
		seq: 1_765_800_010,
		commitSha: "aaaa1111bbbb",
		coreTarball: core1,
		uiTarball: ui1,
		uiBundleSha256: sha256("HOT_UI_SEQ_1"),
		privateKeyPem: privatePem,
	});
	const files = new Map<string, Buffer>([
		["/nsh-core-manifest.json", pkg1.rawManifest],
		["/nsh-core-manifest.sig", Buffer.from(`${pkg1.sigBase64}\n`, "utf8")],
		[`/${pkg1.coreName}`, core1],
		[`/${pkg1.uiName}`, ui1],
	]);
	const baseUrl = await startStaticLoopback(files, onTestFinished);
	const handlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: {
			DRONE_SHELL_VERSION: "0.40.4",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: slotsDir,
			...(withUiDir ? { DRONE_NSH_UI_DIR: uiDir } : {}),
		},
		platform: "darwin",
	});
	return { files, handlers, privatePem, slotsDir, uiDir };
}

it("applies same-version rolling update with UI swap, then restores UI on updates.rollback", async ({
	onTestFinished,
}) => {
	const { files, handlers, privatePem, slotsDir, uiDir } = await setupRollingUiFixture(onTestFinished, true);

	const stableCheck = (await handlers["updates.check"]?.()) as UpdateCheckResult;
	expect(stableCheck).toMatchObject({ channel: "stable", hotUpdateAvailable: false });
	await expect(handlers["updates.setChannel"]?.("nightly")).rejects.toMatchObject({
		code: "INVALID_ARGUMENT",
	});

	const rollingStatus = (await handlers["updates.setChannel"]?.("rolling")) as UpdateStatusSnapshot;
	expect(rollingStatus.channel).toBe("rolling");
	expect(readHotSlotsState(slotsDir).channel).toBe("rolling");

	const rollingCheck = (await handlers["updates.check"]?.()) as UpdateCheckResult;
	expect(rollingCheck).toMatchObject({
		channel: "rolling",
		hotUpdateAvailable: true,
		updateAvailable: true,
		hasUiBundle: true,
		latestSeq: 1_765_800_010,
		latestCommitSha: "aaaa1111bbbb",
	});

	const applied1 = (await handlers["updates.applyHotUpdate"]?.()) as HotUpdateApplyResult;
	expect(applied1).toMatchObject({ ok: true, uiApplied: true, restartRecommended: true });
	expect(await readFile(join(uiDir, "bundle.nshc"), "utf8")).toBe("HOT_UI_SEQ_1");

	const core2 = makeSingleFileTarGz("nsh-host.mjs", "export const seq = 2;\n");
	const ui2 = makeUiTarGz("HOT_UI_SEQ_2", '{"v":3}');
	const pkg2 = signRollingManifest({
		version: "0.40.4",
		seq: 1_765_800_020,
		commitSha: "cccc2222dddd",
		coreTarball: core2,
		uiTarball: ui2,
		uiBundleSha256: sha256("HOT_UI_SEQ_2"),
		privateKeyPem: privatePem,
	});
	files.set("/nsh-core-manifest.json", pkg2.rawManifest);
	files.set("/nsh-core-manifest.sig", Buffer.from(`${pkg2.sigBase64}\n`, "utf8"));
	files.set(`/${pkg2.coreName}`, core2);
	files.set(`/${pkg2.uiName}`, ui2);

	const applied2 = (await handlers["updates.applyHotUpdate"]?.()) as HotUpdateApplyResult;
	expect(applied2.uiApplied).toBe(true);
	expect(await readFile(join(uiDir, "bundle.nshc"), "utf8")).toBe("HOT_UI_SEQ_2");

	const rolled = (await handlers["updates.rollback"]?.()) as UpdateStatusSnapshot;
	expect(rolled).toMatchObject({
		activeSlot: applied1.activeSlot,
		activeCommitSha: "aaaa1111bbbb",
		uiHotApplied: false,
	});
	expect(await readFile(join(uiDir, "bundle.nshc"), "utf8")).toBe("HOT_UI_SEQ_1");
});

it("skips UI swap cleanly when DRONE_NSH_UI_DIR is absent without blocking backend hot slot", async ({
	onTestFinished,
}) => {
	const { handlers } = await setupRollingUiFixture(onTestFinished, false);
	await handlers["updates.setChannel"]?.("rolling");
	const applied = (await handlers["updates.applyHotUpdate"]?.()) as HotUpdateApplyResult;
	expect(applied.ok).toBe(true);
	expect(applied.uiApplied).toBe(false);
	expect(applied.uiSkippedReason).toContain("DRONE_NSH_UI_DIR");
});

it("returns unsupported in dev mode and rejects invalid restart paths", () => {
	const res = requestAppRestart({ env: {}, platform: "darwin", parentPid: 12345 });
	expect(res).toMatchObject({
		ok: false,
		method: "unsupported",
		message: "当前为开发模式或未检测到打包路径，请手动重启应用",
	});
	expect(resolveMacosAppBundlePath("/tmp/not-an-app/bin")).toBeNull();
	expect(resolveWindowsExePath("C:\\Program Files\\Drone\\evil.exe")).toBeNull();
});

it("launches macOS open and Windows PowerShell relaunchers via env vars without shell injection", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-restart-test-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const macExec = join(workDir, "Drone.app", "Contents", "MacOS", "Drone");
	await mkdir(join(workDir, "Drone.app", "Contents", "MacOS"), { recursive: true });
	await writeFile(macExec, "", "utf8");

	const spawnMock = vi.fn(() => ({ unref: vi.fn() }));
	const signalMock = vi.fn();
	const macRes: AppRestartResult = requestAppRestart({
		env: { DRONE_APP_EXEC_PATH: macExec },
		platform: "darwin",
		parentPid: 4242,
		spawnImpl: spawnMock,
		scheduleSignal: signalMock,
	});
	expect(macRes).toMatchObject({ ok: true, method: "macos-open" });
	expect(spawnMock).toHaveBeenCalledWith(
		"/bin/sh",
		["-c", expect.stringContaining('exec /usr/bin/open -n "$DRONE_RELAUNCH_APP"')],
		expect.objectContaining({
			detached: true,
			stdio: "ignore",
			env: expect.objectContaining({
				DRONE_RELAUNCH_APP: join(workDir, "Drone.app"),
				DRONE_RELAUNCH_PPID: "4242",
			}),
		}),
	);
	expect(signalMock).toHaveBeenCalledWith(4242);

	const winExe = join(workDir, "Drone.exe");
	await writeFile(winExe, "MZ", "utf8");
	spawnMock.mockClear();
	signalMock.mockClear();
	const winRes = requestAppRestart({
		env: { DRONE_APP_EXEC_PATH: winExe },
		platform: "win32",
		parentPid: 5353,
		spawnImpl: spawnMock,
		scheduleSignal: signalMock,
	});
	expect(winRes).toMatchObject({ ok: true, method: "windows-relaunch" });
	expect(spawnMock).toHaveBeenCalledWith(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-Command",
			expect.stringContaining("Start-Process -FilePath $env:DRONE_RELAUNCH_EXE"),
		],
		expect.objectContaining({
			windowsHide: true,
			detached: true,
			stdio: "ignore",
			env: expect.objectContaining({ DRONE_RELAUNCH_EXE: winExe, DRONE_RELAUNCH_PPID: "5353" }),
		}),
	);
	expect(signalMock).toHaveBeenCalledWith(5353);
});
