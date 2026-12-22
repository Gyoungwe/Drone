import { createHash, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync as zlibGzip } from "node:zlib";
import { expect, it, vi } from "vitest";
import { runSlotSelfCheck } from "../nsh-updater-self-check";
import { readHotSlotsState } from "../nsh-updater-slots";
import type {
	DroneEvent,
	HomebrewUpgradeResult,
	HotUpdateApplyResult,
	NshHostContext,
	UpdateCheckResult,
} from "../types";
import { createUpdateHandlers } from "./updates";
import { buildTrustedReleaseUrls, CORE_DOWNLOAD_TIMEOUT_MS, UI_DOWNLOAD_TIMEOUT_MS } from "./updates-policy";
import { makeSingleFileTarGz, makeTestKeyPair, signHotManifest } from "./updates-test-helpers";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function makeHostCtx(workDir: string, events: DroneEvent[] = []): NshHostContext {
	return {
		backend: {},
		agentDir: workDir,
		defaultCwd: workDir,
		workspaceRoots: new Set([workDir]),
		emitEvent: (ev) => events.push(ev),
	};
}

function makeUiTarGz(nshcText: string): Buffer {
	const files: Record<string, string> = {
		"bundle.nshc": nshcText,
		"app.json": '{"name":"Drone"}',
		"capabilities.json": "{}",
	};
	const chunks: Buffer[] = [];
	for (const [relPath, content] of Object.entries(files)) {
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
		const pad = data.length % 512 === 0 ? 0 : 512 - (data.length % 512);
		chunks.push(header, data, Buffer.alloc(pad, 0));
	}
	chunks.push(Buffer.alloc(1024, 0));
	return Buffer.from(zlibGzip(Buffer.concat(chunks)));
}

async function startLoopback(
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

it("constructs strictly trusted official URLs per platform", () => {
	expect(buildTrustedReleaseUrls("v0.42.1", "darwin")).toEqual({
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.42.1",
		downloadUrl: "https://github.com/Gyoungwe/Drone/releases/download/v0.42.1/drone-mac-arm64.dmg",
	});
	expect(buildTrustedReleaseUrls("0.42.1", "win32")).toEqual({
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.42.1",
		downloadUrl: "https://github.com/Gyoungwe/Drone/releases/download/v0.42.1/drone-windows-x64.zip",
	});
	expect(buildTrustedReleaseUrls("0.42.1", "linux")).toEqual({
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.42.1",
		downloadUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.42.1",
	});
	expect(buildTrustedReleaseUrls("not-semver", "darwin")).toEqual({
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/latest",
		downloadUrl: "https://github.com/Gyoungwe/Drone/releases/latest",
	});
});

it("rejects 0.42.0 shell with shellUpgradeRequired=true and accepts 0.42.1 shell", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-check-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "export const ok = true;\n");
	const pkg = signHotManifest("0.42.2", 42_002, tgz, privatePem, "0.42.1");
	const files = new Map<string, Buffer>([
		["/nsh-core-manifest.json", pkg.rawManifest],
		["/nsh-core-manifest.sig", Buffer.from(`${pkg.sigBase64}\n`, "utf8")],
		[`/${pkg.filename}`, tgz],
	]);
	const baseUrl = await startLoopback(files, onTestFinished);

	const oldHandlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: {
			DRONE_SHELL_VERSION: "0.42.0",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots-old"),
			DRONE_INSTALL_METHOD: "dmg-portable",
		},
		platform: "darwin",
	});
	const oldRes = (await oldHandlers["updates.check"]?.()) as UpdateCheckResult;
	expect(oldRes).toMatchObject({
		verified: true,
		hotUpdateAvailable: false,
		homebrewUpgradeAvailable: false,
		minShellVersion: "0.42.1",
		shellUpgradeRequired: true,
		latestVersion: "0.42.2",
		updateAvailable: true,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.42.2",
		downloadUrl: "https://github.com/Gyoungwe/Drone/releases/download/v0.42.2/drone-mac-arm64.dmg",
	});
	expect(oldRes.reason).toContain("0.42.0");
	expect(oldRes.reason).toContain("0.42.1");

	const newHandlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: {
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots-new"),
			DRONE_INSTALL_METHOD: "dmg-portable",
		},
		platform: "darwin",
	});
	const newRes = (await newHandlers["updates.check"]?.()) as UpdateCheckResult;
	expect(newRes).toMatchObject({
		verified: true,
		hotUpdateAvailable: true,
		minShellVersion: "0.42.1",
		shellUpgradeRequired: false,
		homebrewUpgradeAvailable: false,
	});
});

it("keeps shellUpgradeRequired=false when signature verification fails", async ({ onTestFinished }) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-badsig-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const pkg = signHotManifest("0.42.2", 42_002, tgz, privatePem, "0.42.1");
	const tampered = Buffer.from(pkg.rawManifest.toString("utf8").replace("0.42.1", "0.99.0"), "utf8");
	const baseUrl = await startLoopback(
		new Map([
			["/nsh-core-manifest.json", tampered],
			["/nsh-core-manifest.sig", Buffer.from(`${pkg.sigBase64}\n`, "utf8")],
		]),
		onTestFinished,
	);
	const handlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: {
			DRONE_SHELL_VERSION: "0.42.0",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots"),
		},
		platform: "darwin",
	});
	const res = (await handlers["updates.check"]?.()) as UpdateCheckResult;
	expect(res).toMatchObject({
		verified: false,
		updateAvailable: false,
		hotUpdateAvailable: false,
		minShellVersion: null,
		shellUpgradeRequired: false,
	});
});

function makeSignedUiFiles(uiText: string) {
	const { privatePem, publicPem } = makeTestKeyPair();
	const coreTgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const uiTgz = makeUiTarGz(uiText);
	const manifest = {
		schemaVersion: 1,
		version: "0.42.2",
		seq: 42_002,
		keyId: "v1",
		publishedAt: "2026-12-22T00:00:00.000Z",
		minShellVersion: "0.42.1",
		bundle: {
			filename: "drone-nsh-core-0.42.2.tgz",
			sha256: sha256(coreTgz),
			bytes: coreTgz.byteLength,
		},
		uiBundle: {
			filename: "drone-ui-bundle-0.42.2.tar.gz",
			sha256: sha256(uiTgz),
			bytes: uiTgz.byteLength,
			bundleSha256: sha256(uiText),
		},
		notes: "ui test",
	};
	const rawManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const sigBase64 = sign(null, rawManifest, privatePem).toString("base64");
	const files = new Map<string, Buffer>([
		["/nsh-core-manifest.json", rawManifest],
		["/nsh-core-manifest.sig", Buffer.from(`${sigBase64}\n`, "utf8")],
		["/drone-nsh-core-0.42.2.tgz", coreTgz],
		["/drone-ui-bundle-0.42.2.tar.gz", uiTgz],
	]);
	return { publicPem, files };
}

function makeSelfCheckManifest(entryText: string) {
	return {
		schemaVersion: 1 as const,
		version: "0.42.2",
		seq: 42_002,
		keyId: "v1",
		publishedAt: "2026-12-22T00:00:00.000Z",
		minShellVersion: "0.42.1",
		entry: "nsh-host.mjs" as const,
		entrySha256: sha256(entryText),
		bundle: { filename: "x.tgz", sha256: "a".repeat(64), bytes: 1 },
		notes: "",
	};
}

it("only flags homebrewUpgradeAvailable for homebrew-cask and preserves flag on brew failure", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-brew-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const pkg = signHotManifest("0.42.2", 42_002, tgz, privatePem, "0.42.1");
	const baseUrl = await startLoopback(
		new Map([
			["/nsh-core-manifest.json", pkg.rawManifest],
			["/nsh-core-manifest.sig", Buffer.from(`${pkg.sigBase64}\n`, "utf8")],
		]),
		onTestFinished,
	);
	const fakeBrew = join(workDir, "fake-brew.sh");
	await writeFile(fakeBrew, '#!/bin/sh\necho "NO_AUTO:$HOMEBREW_NO_AUTO_UPDATE" >&2\nexit 1\n', "utf8");
	await chmod(fakeBrew, 0o755);

	const makeEnv = (method: string, slots: string) => ({
		DRONE_SHELL_VERSION: "0.42.0",
		DRONE_INSTALL_METHOD: method,
		DRONE_HOMEBREW_TEST_BIN: fakeBrew,
		DRONE_UPDATE_BASE_URL: baseUrl,
		DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
		DRONE_UPDATE_STATE_DIR: slots,
	});
	const dmgHandlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: makeEnv("dmg-portable", join(workDir, "slots-dmg")),
		platform: "darwin",
	});
	expect(await dmgHandlers["updates.check"]?.()).toMatchObject({ homebrewUpgradeAvailable: false });

	if (process.platform === "win32") return;
	const slotsBrew = join(workDir, "slots-brew");
	const brewHandlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: makeEnv("homebrew-cask", slotsBrew),
		platform: "darwin",
	});
	expect(await brewHandlers["updates.check"]?.()).toMatchObject({
		homebrewUpgradeAvailable: true,
		updateAvailable: true,
	});
	const failed = (await brewHandlers["updates.upgradeHomebrew"]?.()) as HomebrewUpgradeResult;
	expect(failed.ok).toBe(false);
	expect(failed.stderr).toContain("NO_AUTO:1");
	expect(failed.status.lastResult?.homebrewUpgradeAvailable).toBe(true);
	expect(failed.status.lastResult?.updateAvailable).toBe(true);
	expect(readHotSlotsState(slotsBrew).lastCheckResult?.homebrewUpgradeAvailable).toBe(true);
});

it("uses 120s core timeout, 60s UI timeout, and degrades gracefully on Windows UI lock", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-timeout-ui-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { publicPem, files } = makeSignedUiFiles("BYTECODE_WIN");
	const baseUrl = await startLoopback(files, onTestFinished);
	const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
	onTestFinished(async () => timeoutSpy.mockRestore());
	const handlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: {
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots-win"),
		},
		platform: "win32",
		selfCheckImpl: () => ({ ok: true }),
		uiHotUpdateImpl: () => {
			const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
			err.code = "EBUSY";
			throw err;
		},
	});
	const applied = (await handlers["updates.applyHotUpdate"]?.()) as HotUpdateApplyResult;
	expect(applied).toMatchObject({ ok: true, activeVersion: "0.42.2", uiApplied: false });
	expect(applied.uiSkippedReason).toContain("Windows");
	const timeouts = timeoutSpy.mock.calls.map((c) => c[1]);
	expect(timeouts).toContain(CORE_DOWNLOAD_TIMEOUT_MS);
	expect(timeouts).toContain(UI_DOWNLOAD_TIMEOUT_MS);
});

it("emits error progress when UI swap fails with non-lock error", async ({ onTestFinished }) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-uierr-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { publicPem, files } = makeSignedUiFiles("BYTECODE_ERR");
	const baseUrl = await startLoopback(files, onTestFinished);
	const events: DroneEvent[] = [];
	const handlers = createUpdateHandlers(makeHostCtx(workDir, events), {
		env: {
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots"),
		},
		platform: "darwin",
		uiHotUpdateImpl: () => {
			throw new Error("corrupt ui bundle");
		},
	});
	await expect(handlers["updates.applyHotUpdate"]?.()).rejects.toThrow("corrupt ui bundle");
	expect(events.some((e) => e.type === "update_progress" && e.stage === "error")).toBe(true);
});

it("runs real --self-check subprocess and enforces timeout", async ({ onTestFinished }) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-selfcheck-sub-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const okEntry = [
		'import { createHash } from "node:crypto";',
		'import { readFileSync } from "node:fs";',
		'import { fileURLToPath } from "node:url";',
		'const sha = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");',
		'if (process.env.DRONE_NSH_PACKAGED !== "1" || process.env.DRONE_NSH_HOST_SHA256 !== sha) process.exit(2);',
		'console.log(JSON.stringify({ ok: true, mode: "packaged", entrySha256: sha }));',
	].join("\n");
	const okDir = join(workDir, "ok");
	const slowDir = join(workDir, "slow");
	await mkdir(okDir, { recursive: true });
	await mkdir(slowDir, { recursive: true });
	await writeFile(join(okDir, "nsh-host.mjs"), okEntry, "utf8");
	expect(runSlotSelfCheck(okDir, makeSelfCheckManifest(okEntry))).toEqual({ ok: true });
	const slowEntry = "setTimeout(() => {}, 5000);\n";
	await writeFile(join(slowDir, "nsh-host.mjs"), slowEntry, "utf8");
	expect(runSlotSelfCheck(slowDir, makeSelfCheckManifest(slowEntry), process.env, 100)).toMatchObject({
		ok: false,
		reason: expect.stringContaining("timed out"),
	});
});

it("rolls back extracted slot and leaves state.json unchanged when selfCheck fails", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-selfcheck-rb-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const coreTgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const pkg = signHotManifest("0.42.2", 42_002, coreTgz, privatePem, "0.42.1");
	const baseUrl = await startLoopback(
		new Map([
			["/nsh-core-manifest.json", pkg.rawManifest],
			["/nsh-core-manifest.sig", Buffer.from(`${pkg.sigBase64}\n`, "utf8")],
			[`/${pkg.filename}`, coreTgz],
		]),
		onTestFinished,
	);
	const slotsDir = join(workDir, "slots-rollback");
	const events: DroneEvent[] = [];
	const handlers = createUpdateHandlers(makeHostCtx(workDir, events), {
		env: {
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: slotsDir,
		},
		platform: "darwin",
		selfCheckImpl: () => ({ ok: false, reason: "simulated self-check failure" }),
	});
	await expect(handlers["updates.applyHotUpdate"]?.()).rejects.toThrow("simulated self-check failure");
	expect(readHotSlotsState(slotsDir)).toMatchObject({ activeSlot: null, highWaterSeq: 0 });
	expect(await readdir(join(slotsDir, "slots"))).toEqual([]);
	expect(events.some((e) => e.type === "update_progress" && e.stage === "error")).toBe(true);
});
