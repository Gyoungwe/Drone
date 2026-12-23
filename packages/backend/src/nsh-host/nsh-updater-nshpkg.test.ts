import { createHash, sign } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { makeSingleFileTarGz, makeTestKeyPair } from "../../test/helpers/updates-test-helpers";
import { createUpdateHandlers } from "./handlers/updates";
import { requestAppRestart, resolveMacosAppBundlePath } from "./handlers/updates-restart";
import { verifyNshHotManifest } from "./nsh-updater-crypto";
import {
	applyUiNshPackageUpdate,
	DRONE_APP_ID,
	hasEmbeddedNshPkgTrust,
	resolveNshPkgNextPath,
} from "./nsh-updater-nshpkg";
import { readHotSlotsState } from "./nsh-updater-slots";
import type { HotUpdateApplyResult, NshHostContext } from "./types";

const sha256 = (buf: Uint8Array | string) => createHash("sha256").update(buf).digest("hex");

function makeUiTarGz(nshcText: string) {
	const files: Record<string, string> = {
		"bundle.nshc": nshcText,
		"app.json": '{"name":"Drone","id":"ai.drone.desktop","version":"0.42.1"}',
		"capabilities.json": "{}",
	};
	const chunks: Buffer[] = [];
	for (const [relPath, content] of Object.entries(files)) {
		const data = Buffer.from(content, "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(relPath, 0, 100, "utf8");
		const octalSize = data.length.toString(8).padStart(11, "0");
		header.write(`0000600\x000000000\x000000000\x00${octalSize}\x0000000000000\x00`, 100, 48, "ascii");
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

function makeCtx(workDir: string): NshHostContext {
	return { agentDir: join(workDir, "agent"), emitEvent: vi.fn() } as unknown as NshHostContext;
}

async function startStatic(files: Map<string, Buffer>, onTestFinished: (fn: () => Promise<void>) => void) {
	const server = createServer((req, res) => {
		const buf = files.get(req.url ?? "");
		if (!buf) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { "Content-Length": String(buf.byteLength) }).end(buf);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it("validates embedded nsh-updater.json trust and rejects symlinks or invalid configs", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-trust-"));
	try {
		const uiDir = join(dir, "nsh");
		const assetsDir = join(uiDir, "assets");
		mkdirSync(assetsDir, { recursive: true });
		expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: uiDir })).toBe(false);

		const cfgPath = join(assetsDir, "nsh-updater.json");
		writeFileSync(cfgPath, JSON.stringify({ id: "wrong.app", packages: { roots: ["abc"] } }));
		expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: uiDir })).toBe(false);

		writeFileSync(cfgPath, JSON.stringify({ id: DRONE_APP_ID, packages: { roots: [] } }));
		expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: uiDir })).toBe(false);

		writeFileSync(cfgPath, JSON.stringify({ id: DRONE_APP_ID, packages: { roots: ["rootPubBase64=="] } }));
		expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: uiDir })).toBe(true);

		if (process.platform !== "win32") {
			const outside = join(dir, "outside.json");
			writeFileSync(outside, JSON.stringify({ id: DRONE_APP_ID, packages: { roots: ["root"] } }));
			rmSync(cfgPath);
			symlinkSync(outside, cfgPath);
			expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: uiDir })).toBe(false);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("resolves updates/next.nshpkg across platforms and rejects unsafe paths", () => {
	expect(resolveNshPkgNextPath({ HOME: "/Users/alice" }, "darwin")).toBe(
		"/Users/alice/Library/Application Support/ai.drone.desktop/updates/next.nshpkg",
	);
	expect(resolveNshPkgNextPath({ APPDATA: "C:\\Users\\alice\\AppData\\Roaming" }, "win32")).toBe(
		"C:\\Users\\alice\\AppData\\Roaming\\ai.drone.desktop\\updates\\next.nshpkg",
	);
	expect(resolveNshPkgNextPath({ APPDATA: "C:/Users/alice/AppData/Roaming" }, "win32")).toBe(
		"C:\\Users\\alice\\AppData\\Roaming\\ai.drone.desktop\\updates\\next.nshpkg",
	);
	expect(resolveNshPkgNextPath({ HOME: "/home/alice" }, "linux")).toBe(
		"/home/alice/.local/share/ai.drone.desktop/updates/next.nshpkg",
	);
	expect(resolveNshPkgNextPath({ XDG_DATA_HOME: "/custom/data", HOME: "/home/alice" }, "linux")).toBe(
		"/custom/data/ai.drone.desktop/updates/next.nshpkg",
	);
	expect(resolveNshPkgNextPath({ HOME: "/Users/../evil" }, "darwin")).toBeNull();
	expect(resolveNshPkgNextPath({ APPDATA: "\\\\server\\share" }, "win32")).toBeNull();
	expect(resolveNshPkgNextPath({}, "darwin")).toBeNull();
});

it("atomically writes verified next.nshpkg with safe perms and blocks symlinks or bad hashes", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-write-"));
	try {
		const pkgBuf = Buffer.from("SIGNED_NSHPKG_TEST_BYTES", "utf8");
		const expectedSha = sha256(pkgBuf);
		const targetNext = join(dir, DRONE_APP_ID, "updates", "next.nshpkg");

		expect(() =>
			applyUiNshPackageUpdate({
				pkgBuffer: pkgBuf,
				expectedSha256: "0".repeat(64),
				targetNextPath: targetNext,
			}),
		).toThrow(/SHA-256 mismatch/);
		expect(() =>
			applyUiNshPackageUpdate({
				pkgBuffer: Buffer.alloc(0),
				expectedSha256: expectedSha,
				targetNextPath: targetNext,
			}),
		).toThrow(/size out of bounds/);

		const res = applyUiNshPackageUpdate({
			pkgBuffer: pkgBuf,
			expectedSha256: expectedSha,
			targetNextPath: targetNext,
		});
		expect(res.applied).toBe(true);
		expect(readFileSync(targetNext).equals(pkgBuf)).toBe(true);
		expect(readdirSync(join(dir, DRONE_APP_ID, "updates"))).toEqual(["next.nshpkg"]);
		if (process.platform !== "win32") {
			expect(lstatSync(join(dir, DRONE_APP_ID, "updates")).mode & 0o777).toBe(0o700);
			expect(lstatSync(targetNext).mode & 0o777).toBe(0o600);
			rmSync(targetNext);
			const decoy = join(dir, "decoy");
			writeFileSync(decoy, "x");
			symlinkSync(decoy, targetNext);
			expect(() =>
				applyUiNshPackageUpdate({
					pkgBuffer: pkgBuf,
					expectedSha256: expectedSha,
					targetNextPath: targetNext,
				}),
			).toThrow(/symlink/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("validates manifest uiPackage strictly and remains compatible when absent", () => {
	const { privatePem, publicPem } = makeTestKeyPair();
	const core = makeSingleFileTarGz("nsh-host.mjs", "export const ok = true;\n");
	const makeManifest = (uiPackage?: unknown) => {
		const raw = Buffer.from(
			JSON.stringify({
				schemaVersion: 1,
				version: "0.42.1",
				seq: 100,
				keyId: "v1",
				publishedAt: "2026-12-22T00:00:00.000Z",
				minShellVersion: "0.42.1",
				channel: "rolling",
				bundle: { filename: "core.tgz", sha256: sha256(core), bytes: core.byteLength },
				...(uiPackage !== undefined ? { uiPackage } : {}),
				notes: "",
			}),
		);
		const sig = sign(null, raw, privatePem).toString("base64");
		return verifyNshHotManifest(raw, sig, {
			highWaterSeq: 0,
			shellVersion: "0.42.1",
			publicKeys: { v1: publicPem },
		});
	};

	expect(makeManifest(undefined).ok).toBe(true);
	expect(makeManifest({ filename: "ui.nshpkg", sha256: "a".repeat(64), bytes: 10, build: 100 }).ok).toBe(
		true,
	);
	expect(makeManifest({ filename: "ui.tar.gz", sha256: "a".repeat(64), bytes: 10, build: 100 }).ok).toBe(
		false,
	);
	expect(makeManifest({ filename: "../ui.nshpkg", sha256: "a".repeat(64), bytes: 10, build: 100 }).ok).toBe(
		false,
	);
	expect(
		makeManifest({ filename: "ui.nshpkg", sha256: "a".repeat(64), bytes: 10, build: 0x1_0000_0000 }).ok,
	).toBe(false);
	expect(makeManifest({ filename: "ui.nshpkg", sha256: "bad", bytes: 10, build: 100 }).ok).toBe(false);
});

async function createDualModeFixture(onTestFinished: (fn: () => Promise<void>) => void) {
	const { privatePem, publicPem } = makeTestKeyPair();
	const core = makeSingleFileTarGz("nsh-host.mjs", "export const v = 2;\n");
	const uiTar = makeUiTarGz("NEW_UI_BYTECODE");
	const uiPkg = Buffer.from("FAKE_SIGNED_NSHPKG_V2", "utf8");
	const seq = 1_798_000_123;
	const coreName = `drone-nsh-core-0.42.1-seq${seq}.tgz`;
	const uiName = `drone-ui-bundle-0.42.1-seq${seq}.tar.gz`;
	const pkgName = `drone-ui-bundle-0.42.1-seq${seq}.nshpkg`;
	const rawManifest = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			version: "0.42.1",
			seq,
			keyId: "v1",
			publishedAt: "2026-12-22T12:00:00.000Z",
			minShellVersion: "0.42.1",
			channel: "rolling",
			bundle: { filename: coreName, sha256: sha256(core), bytes: core.byteLength },
			uiBundle: {
				filename: uiName,
				sha256: sha256(uiTar),
				bytes: uiTar.byteLength,
				bundleSha256: sha256("NEW_UI_BYTECODE"),
			},
			uiPackage: { filename: pkgName, sha256: sha256(uiPkg), bytes: uiPkg.byteLength, build: seq },
			notes: "dual mode",
		}),
	);
	const files = new Map<string, Buffer>([
		["/nsh-core-manifest.json", rawManifest],
		["/nsh-core-manifest.sig", Buffer.from(sign(null, rawManifest, privatePem).toString("base64"))],
		[`/${coreName}`, core],
		[`/${uiName}`, uiTar],
		[`/${pkgName}`, uiPkg],
	]);
	return { baseUrl: await startStatic(files, onTestFinished), publicPem, uiPkg };
}

async function applyRollingUpdate(
	workDir: string,
	uiDir: string,
	slotsDir: string,
	baseUrl: string,
	publicPem: string,
	fakeHome: string,
) {
	const baseEnv = process.platform === "win32" ? { APPDATA: fakeHome } : { HOME: fakeHome };
	const handlers = createUpdateHandlers(makeCtx(workDir), {
		platform: process.platform,
		env: {
			...baseEnv,
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_NSH_UI_DIR: uiDir,
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: slotsDir,
		},
		selfCheckImpl: () => ({ ok: true }),
	});
	await handlers["updates.setChannel"]?.("rolling");
	return (await handlers["updates.applyHotUpdate"]?.()) as HotUpdateApplyResult;
}

it("uses .nshpkg without touching Resources/nsh on new shells and normalizes 0755/0644 on legacy shells", async ({
	onTestFinished,
}) => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-dual-mode-"));
	onTestFinished(async () => rmSync(workDir, { recursive: true, force: true }));
	const { baseUrl, publicPem, uiPkg } = await createDualModeFixture(onTestFinished);
	const fakeHome = join(workDir, "home");

	const newUiDir = join(workDir, "new-app/Contents/Resources/nsh");
	mkdirSync(join(newUiDir, "assets"), { recursive: true });
	writeFileSync(join(newUiDir, "bundle.nshc"), "OLD_SHIPPED_UI");
	writeFileSync(
		join(newUiDir, "assets/nsh-updater.json"),
		JSON.stringify({ id: DRONE_APP_ID, packages: { roots: ["rootPub"] } }),
	);
	const newSlotsDir = join(workDir, "slots-new");
	const newApplied = await applyRollingUpdate(workDir, newUiDir, newSlotsDir, baseUrl, publicPem, fakeHome);
	expect(newApplied.ok).toBe(true);
	expect(newApplied.uiApplied).toBe(true);
	expect(readFileSync(join(newUiDir, "bundle.nshc"), "utf8")).toBe("OLD_SHIPPED_UI");
	const nextPkgPath =
		resolveNshPkgNextPath(
			process.platform === "win32" ? { APPDATA: fakeHome } : { HOME: fakeHome },
			process.platform,
		) ?? "";
	expect(readFileSync(nextPkgPath).equals(uiPkg)).toBe(true);
	expect(readHotSlotsState(newSlotsDir)).toMatchObject({
		uiHotApplied: true,
		uiBackupDir: null,
		uiTargetDir: null,
		uiBundleSha256: sha256(uiPkg),
	});

	const oldUiDir = join(workDir, "old-app/Contents/Resources/nsh");
	mkdirSync(oldUiDir, { recursive: true });
	writeFileSync(join(oldUiDir, "bundle.nshc"), "OLD_LEGACY_UI");
	const oldApplied = await applyRollingUpdate(
		workDir,
		oldUiDir,
		join(workDir, "slots-old"),
		baseUrl,
		publicPem,
		fakeHome,
	);
	expect(oldApplied.ok).toBe(true);
	expect(oldApplied.uiApplied).toBe(true);
	expect(readFileSync(join(oldUiDir, "bundle.nshc"), "utf8")).toBe("NEW_UI_BYTECODE");
	if (process.platform !== "win32") {
		expect(lstatSync(oldUiDir).mode & 0o777).toBe(0o755);
		expect(lstatSync(join(oldUiDir, "bundle.nshc")).mode & 0o777).toBe(0o644);
	}
});

it("handles relaunch spawn failures without signaling parent and aborts on exit timeout", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-restart-hardening-"));
	try {
		const isWin = process.platform === "win32";
		const execPath = isWin ? join(dir, "Drone.exe") : join(dir, "Drone.app", "Contents", "MacOS", "Drone");
		if (isWin) {
			writeFileSync(execPath, "MZ", "utf8");
		} else {
			mkdirSync(join(dir, "Drone.app", "Contents", "MacOS"), { recursive: true });
			writeFileSync(execPath, "", "utf8");
			expect(resolveMacosAppBundlePath(execPath)).toBe(join(dir, "Drone.app"));
		}
		const targetPlatform = isWin ? "win32" : "darwin";
		const launcherName = isWin ? "powershell.exe" : "/bin/sh";

		const signalSpy = vi.fn();
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const failed = requestAppRestart({
				env: { DRONE_APP_EXEC_PATH: execPath },
				platform: targetPlatform,
				parentPid: 9999,
				spawnImpl: () => {
					throw new Error(`ENOENT ${launcherName}`);
				},
				scheduleSignal: signalSpy,
			});
			expect(failed.ok).toBe(false);
			expect(failed.reason).toContain("ENOENT");
			expect(signalSpy).not.toHaveBeenCalled();
			expect(stderrSpy).toHaveBeenCalled();

			let errorListener: ((err: unknown) => void) | undefined;
			let capturedScript = "";
			const okRes = requestAppRestart({
				env: { DRONE_APP_EXEC_PATH: execPath },
				platform: targetPlatform,
				parentPid: 9999,
				spawnImpl: (_cmd, args) => {
					capturedScript = String(args.at(-1) ?? "");
					return {
						unref: vi.fn(),
						on: (event, listener) => {
							if (event === "error") errorListener = listener;
						},
					};
				},
				scheduleSignal: signalSpy,
			});
			expect(okRes.ok).toBe(true);
			expect(capturedScript).toContain("aborting relaunch");
			expect(capturedScript).toContain(
				isWin ? "Get-Process -Id $pidNum" : 'if kill -0 "$DRONE_RELAUNCH_PPID"',
			);
			errorListener?.(new Error("spawn async boom"));
			expect(stderrSpy.mock.calls.some((c) => String(c[0]).includes("spawn async boom"))).toBe(true);
		} finally {
			stderrSpy.mockRestore();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
