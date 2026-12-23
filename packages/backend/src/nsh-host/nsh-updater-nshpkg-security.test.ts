import { createHash, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { makeSingleFileTarGz, makeTestKeyPair } from "../../test/helpers/updates-test-helpers";
import { createUpdateHandlers } from "./handlers/updates";
import {
	requestAppRestart,
	requestAppRestartAsync,
	resolveMacosAppBundlePath,
} from "./handlers/updates-restart";
import { verifyNshHotManifest } from "./nsh-updater-crypto";
import {
	applyUiNshPackageUpdate,
	DRONE_APP_ID,
	hasEmbeddedNshPkgTrust,
	resolveNshPkgNextPath,
} from "./nsh-updater-nshpkg";
import type { NshHostContext } from "./types";

const sha256 = (buf: Uint8Array | string) => createHash("sha256").update(buf).digest("hex");

async function startFixtureServer(
	files: Map<string, Buffer>,
	onTestFinished: (fn: () => Promise<void>) => void,
): Promise<string> {
	const server = createServer((req, res) => {
		const buf = files.get(req.url ?? "");
		if (!buf) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { "Content-Length": String(buf.byteLength) }).end(buf);
	});
	await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
	onTestFinished(() => new Promise<void>((res) => server.close(() => res())));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function makeAsyncMockSpawn(event: "error" | "spawn", payload?: unknown) {
	return () => {
		const listeners: Record<string, ((...a: unknown[]) => void)[]> = {};
		queueMicrotask(() => {
			for (const fn of listeners[event] ?? []) fn(payload);
		});
		return {
			unref: vi.fn(),
			once: (ev: string, fn: (...a: unknown[]) => void) => {
				listeners[ev] = [...(listeners[ev] ?? []), fn];
			},
		};
	};
}

it("blocks invalid target shapes, app-bundle paths, and expectedBytes mismatch in applyUiNshPackageUpdate", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-sec-"));
	try {
		const pkgBuf = Buffer.from("SIGNED_NSHPKG_SECURITY_TEST", "utf8");
		const expectedSha256 = sha256(pkgBuf);
		expect(() =>
			applyUiNshPackageUpdate({
				pkgBuffer: pkgBuf,
				expectedSha256,
				targetNextPath: join(dir, "other", "next.nshpkg"),
			}),
		).toThrow(/Unsafe target path/);
		expect(() =>
			applyUiNshPackageUpdate({
				pkgBuffer: pkgBuf,
				expectedSha256,
				expectedBytes: pkgBuf.byteLength + 1,
				targetNextPath: join(dir, DRONE_APP_ID, "updates", "next.nshpkg"),
			}),
		).toThrow(/size mismatch/);
		expect(() =>
			applyUiNshPackageUpdate({
				pkgBuffer: pkgBuf,
				expectedSha256,
				targetNextPath: join(
					dir,
					"Drone.app",
					"Contents",
					"Resources",
					DRONE_APP_ID,
					"updates",
					"next.nshpkg",
				),
			}),
		).toThrow(/inside app bundle/);
		const uiDir = join(dir, "shipped-ui");
		mkdirSync(uiDir, { recursive: true });
		expect(() =>
			applyUiNshPackageUpdate({
				pkgBuffer: pkgBuf,
				expectedSha256,
				targetNextPath: join(uiDir, DRONE_APP_ID, "updates", "next.nshpkg"),
				forbiddenUiDir: uiDir,
			}),
		).toThrow(/DRONE_NSH_UI_DIR/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("blocks ancestor symlinks, dangling symlinks, and cross-platform/control-char paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-sym-"));
	try {
		const pkgBuf = Buffer.from("SIGNED_NSHPKG_SYMLINK_TEST", "utf8");
		const expectedSha256 = sha256(pkgBuf);
		if (process.platform !== "win32") {
			const fakeHome = join(dir, "home-symlink");
			const evilTarget = join(dir, "evil-dir");
			mkdirSync(join(fakeHome, "Library"), { recursive: true });
			mkdirSync(evilTarget, { recursive: true });
			symlinkSync(evilTarget, join(fakeHome, "Library", "Application Support"));
			expect(() =>
				applyUiNshPackageUpdate({
					pkgBuffer: pkgBuf,
					expectedSha256,
					targetNextPath: join(
						fakeHome,
						"Library",
						"Application Support",
						DRONE_APP_ID,
						"updates",
						"next.nshpkg",
					),
					baseDir: fakeHome,
				}),
			).toThrow(/symlink/);

			const danglingUpdates = join(dir, "dangling", DRONE_APP_ID, "updates");
			mkdirSync(danglingUpdates, { recursive: true });
			const danglingTarget = join(danglingUpdates, "next.nshpkg");
			symlinkSync(join(dir, "does-not-exist"), danglingTarget);
			expect(() =>
				applyUiNshPackageUpdate({
					pkgBuffer: pkgBuf,
					expectedSha256,
					targetNextPath: danglingTarget,
				}),
			).toThrow(/symlink/);
		}
		expect(resolveNshPkgNextPath({ HOME: "C:\\Users\\alice" }, "darwin")).toBeNull();
		expect(resolveNshPkgNextPath({ HOME: "/Users/alice\x07" }, "darwin")).toBeNull();
		expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: "C:\\Program Files\\Drone\\nsh" }, "darwin")).toBe(
			false,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rejects malformed uiPackage filenames and invalid numeric bounds in manifest verification", () => {
	const { privatePem, publicPem } = makeTestKeyPair();
	const core = makeSingleFileTarGz("nsh-host.mjs", "export const ok = true;\n");
	const checkPkg = (uiPackage: unknown) => {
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
				uiPackage,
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
	for (const badName of [".nshpkg", "..nshpkg", "foo..bar.nshpkg", "-flag.nshpkg", "sub/a.nshpkg"]) {
		expect(checkPkg({ filename: badName, sha256: "a".repeat(64), bytes: 10, build: 100 }).ok).toBe(false);
	}
	for (const badBuild of [0, -1, 1.5, "100", "0100", 0x1_0000_0000]) {
		expect(checkPkg({ filename: "ui.nshpkg", sha256: "a".repeat(64), bytes: 10, build: badBuild }).ok).toBe(
			false,
		);
	}
	for (const badBytes of [0, -5, 1.2, "10", 33 * 1024 * 1024]) {
		expect(checkPkg({ filename: "ui.nshpkg", sha256: "a".repeat(64), bytes: badBytes, build: 100 }).ok).toBe(
			false,
		);
	}
});

it("removes staged next.nshpkg when core slot self-check fails during dual-mode hot update", async ({
	onTestFinished,
}) => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-nshpkg-rollback-"));
	onTestFinished(() => rmSync(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const core = makeSingleFileTarGz("nsh-host.mjs", "export const v = 2;\n");
	const uiPkg = Buffer.from("ROLLBACK_ME_NSHPKG", "utf8");
	const seq = 1_798_000_999;
	const coreName = `drone-nsh-core-0.42.1-seq${seq}.tgz`;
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
			uiPackage: { filename: pkgName, sha256: sha256(uiPkg), bytes: uiPkg.byteLength, build: seq },
			notes: "rollback test",
		}),
	);
	const files = new Map<string, Buffer>([
		["/nsh-core-manifest.json", rawManifest],
		["/nsh-core-manifest.sig", Buffer.from(sign(null, rawManifest, privatePem).toString("base64"))],
		[`/${coreName}`, core],
		[`/${pkgName}`, uiPkg],
	]);
	const baseUrl = await startFixtureServer(files, onTestFinished);
	const fakeHome = join(workDir, "home");
	const uiDir = join(workDir, "app/Contents/Resources/nsh");
	mkdirSync(join(uiDir, "assets"), { recursive: true });
	writeFileSync(
		join(uiDir, "assets/nsh-updater.json"),
		JSON.stringify({ id: DRONE_APP_ID, packages: { roots: ["rootPub"] } }),
	);
	const ctx = { agentDir: join(workDir, "agent"), emitEvent: vi.fn() } as unknown as NshHostContext;
	const baseEnv = process.platform === "win32" ? { APPDATA: fakeHome } : { HOME: fakeHome };
	const handlers = createUpdateHandlers(ctx, {
		platform: process.platform,
		env: {
			...baseEnv,
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_NSH_UI_DIR: uiDir,
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots"),
		},
		selfCheckImpl: () => ({ ok: false, reason: "simulated self-check failure" }),
	});
	await handlers["updates.setChannel"]?.("rolling");
	const checkRes = (await handlers["updates.check"]?.()) as { hasUiBundle?: boolean; assetBytes?: number };
	expect(checkRes.hasUiBundle).toBe(true);
	expect(checkRes.assetBytes).toBe(core.byteLength + uiPkg.byteLength);
	await expect(handlers["updates.applyHotUpdate"]?.()).rejects.toThrow(/simulated self-check failure/);
	const nextPkgPath =
		process.platform === "win32"
			? join(fakeHome, DRONE_APP_ID, "updates", "next.nshpkg")
			: process.platform === "linux"
				? join(fakeHome, ".local", "share", DRONE_APP_ID, "updates", "next.nshpkg")
				: join(fakeHome, "Library", "Application Support", DRONE_APP_ID, "updates", "next.nshpkg");
	expect(existsSync(nextPkgPath)).toBe(false);
});

it("hardens restart PID bounds, control chars, traversal, and symlinked macOS bundle dirs", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-restart-path-"));
	try {
		const macExec = join(dir, "Drone.app", "Contents", "MacOS", "Drone");
		mkdirSync(join(dir, "Drone.app", "Contents", "MacOS"), { recursive: true });
		writeFileSync(macExec, "", "utf8");
		expect(
			requestAppRestart({ env: { DRONE_APP_EXEC_PATH: macExec }, platform: "darwin", parentPid: 0x80000000 }),
		).toMatchObject({ ok: false, method: "unsupported" });
		expect(resolveMacosAppBundlePath(`${macExec}\x07`)).toBeNull();
		expect(resolveMacosAppBundlePath(`${dir}/Drone.app/Contents/../Contents/MacOS/Drone`)).toBeNull();
		expect(resolveMacosAppBundlePath("C:\\Drone.app\\Contents\\MacOS\\Drone")).toBeNull();
		if (process.platform !== "win32") {
			const symlinkApp = join(dir, "Sym.app");
			const realContents = join(dir, "real-contents");
			mkdirSync(join(realContents, "MacOS"), { recursive: true });
			writeFileSync(join(realContents, "MacOS", "Drone"), "", "utf8");
			mkdirSync(symlinkApp, { recursive: true });
			symlinkSync(realContents, join(symlinkApp, "Contents"));
			expect(resolveMacosAppBundlePath(join(symlinkApp, "Contents", "MacOS", "Drone"))).toBeNull();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("exposes async spawn errors without signaling parent and hardens Windows PowerShell script", async () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-restart-async-"));
	const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		const signalSpy = vi.fn();
		if (process.platform !== "win32") {
			const macExec = join(dir, "Drone.app", "Contents", "MacOS", "Drone");
			mkdirSync(join(dir, "Drone.app", "Contents", "MacOS"), { recursive: true });
			writeFileSync(macExec, "", "utf8");
			const asyncFail = await requestAppRestartAsync({
				env: { DRONE_APP_EXEC_PATH: macExec },
				platform: "darwin",
				parentPid: 9999,
				spawnImpl: makeAsyncMockSpawn("error", new Error("spawn /bin/sh ENOENT")),
				scheduleSignal: signalSpy,
			});
			expect(asyncFail.ok).toBe(false);
			expect(asyncFail.reason).toContain("ENOENT");
			expect(signalSpy).not.toHaveBeenCalled();
		}

		const winExe = join(dir, "Drone.exe");
		writeFileSync(winExe, "MZ", "utf8");
		const winAsyncFail = await requestAppRestartAsync({
			env: { DRONE_APP_EXEC_PATH: winExe },
			platform: "win32",
			parentPid: 8888,
			spawnImpl: makeAsyncMockSpawn("error", new Error("spawn powershell.exe ENOENT")),
			scheduleSignal: signalSpy,
		});
		expect(winAsyncFail.ok).toBe(false);
		expect(winAsyncFail.reason).toContain("ENOENT");
		expect(signalSpy).not.toHaveBeenCalled();

		let winScript = "";
		const asyncOk = await requestAppRestartAsync({
			env: { DRONE_APP_EXEC_PATH: winExe },
			platform: "win32",
			parentPid: 8888,
			spawnImpl: (_cmd, args) => {
				winScript = String(args.at(-1) ?? "");
				return makeAsyncMockSpawn("spawn")();
			},
			scheduleSignal: signalSpy,
		});
		expect(asyncOk).toMatchObject({ ok: true, method: "windows-relaunch" });
		expect(winScript).toContain("$ErrorActionPreference = 'Stop'");
		expect(winScript).toContain("if ($pidNum -le 1) { exit 1 }");
		expect(signalSpy).toHaveBeenCalledWith(8888);
	} finally {
		stderrSpy.mockRestore();
		rmSync(dir, { recursive: true, force: true });
	}
});
