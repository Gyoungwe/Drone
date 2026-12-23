import { createHash, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync as zlibGzip } from "node:zlib";
import { expect, it } from "vitest";
import {
	makeSingleFileTarGz,
	makeTestKeyPair,
	signHotManifest,
} from "../../../test/helpers/updates-test-helpers";
import { runSlotSelfCheck } from "../nsh-updater-self-check";
import { applyHotUpdateToSlot, readHotSlotsState } from "../nsh-updater-slots";
import type { DroneEvent, NshHostContext, UpdateCheckResult } from "../types";
import { createUpdateHandlers } from "./updates";
import {
	buildTrustedReleaseUrls,
	computeShellUpgradeState,
	TRUSTED_RELEASES_LATEST_URL,
} from "./updates-policy";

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
		bundle: { filename: "drone-nsh-core-0.42.2.tgz", sha256: sha256(coreTgz), bytes: coreTgz.byteLength },
		uiBundle: {
			filename: "drone-ui-bundle-0.42.2.tar.gz",
			sha256: sha256(uiTgz),
			bytes: uiTgz.byteLength,
			bundleSha256: sha256(uiText),
		},
		notes: "ui security test",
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

it("rejects path traversal, control chars, and malformed semver in buildTrustedReleaseUrls", () => {
	for (const badVersion of [
		"../0.42.1",
		"0.42.1/evil",
		"0.42.1\\evil",
		"0.42.1?x=1",
		"0.42.1#frag",
		"0.42.1@evil.example",
		"0.42.1-..",
		"0.42.1-a..b",
		"01.02.03",
		"0.42.1-01",
		"0.42.1\r\n",
		" 0.42.1",
		"0.42.1\0",
		"https://evil.example/v0.42.1",
		`0.42.1-${"a".repeat(80)}`,
	]) {
		expect(buildTrustedReleaseUrls(badVersion, "darwin")).toEqual({
			releaseUrl: TRUSTED_RELEASES_LATEST_URL,
			downloadUrl: TRUSTED_RELEASES_LATEST_URL,
		});
	}
});

it("preserves verified check state on tampered manifest and avoids false shellUpgradeRequired after apply", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-preserve-verified-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const pkg = signHotManifest("0.42.2", 42_002, tgz, privatePem, "0.42.1");
	const files = new Map<string, Buffer>([
		["/nsh-core-manifest.json", pkg.rawManifest],
		["/nsh-core-manifest.sig", Buffer.from(`${pkg.sigBase64}\n`, "utf8")],
	]);
	const baseUrl = await startLoopback(files, onTestFinished);
	const slotsDir = join(workDir, "slots");
	const handlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: {
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: slotsDir,
			DRONE_INSTALL_METHOD: "homebrew-cask",
		},
		platform: "darwin",
	});
	expect(await handlers["updates.check"]?.()).toMatchObject({ verified: true, hotUpdateAvailable: true });

	files.set(
		"/nsh-core-manifest.json",
		Buffer.from(pkg.rawManifest.toString("utf8").replace("0.42.2", "9.9.9"), "utf8"),
	);
	const tamperedRes = (await handlers["updates.check"]?.()) as UpdateCheckResult;
	expect(tamperedRes).toMatchObject({
		verified: false,
		updateAvailable: false,
		hotUpdateAvailable: false,
		homebrewUpgradeAvailable: false,
		shellUpgradeRequired: false,
		latestVersion: "0.42.1",
		releaseUrl: TRUSTED_RELEASES_LATEST_URL,
		downloadUrl: TRUSTED_RELEASES_LATEST_URL,
	});
	expect(readHotSlotsState(slotsDir).lastCheckResult).toMatchObject({
		verified: true,
		latestVersion: "0.42.2",
		hotUpdateAvailable: true,
	});
	expect(
		computeShellUpgradeState({
			shellVersion: "0.40.1",
			currentVersion: "0.40.2",
			latestVersion: "0.40.2",
			minShellVersion: "0.40.0",
			verified: true,
			hotUpdateAvailable: false,
		}),
	).toEqual({ shellIncompatible: false, shellUpgradeRequired: false });
	expect(
		computeShellUpgradeState({
			shellVersion: "0.42.0",
			latestVersion: "0.42.2",
			minShellVersion: "not-semver",
			verified: false,
			hotUpdateAvailable: false,
		}),
	).toEqual({ shellIncompatible: false, shellUpgradeRequired: false });
});

it("never swallows non-Windows UI lock errors or Windows UI network EACCES errors", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-uilock-boundary-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { publicPem, files } = makeSignedUiFiles("BYTECODE_BOUNDARY");
	const baseUrl = await startLoopback(files, onTestFinished);

	const darwinEvents: DroneEvent[] = [];
	const darwinHandlers = createUpdateHandlers(makeHostCtx(workDir, darwinEvents), {
		env: {
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots-darwin"),
		},
		platform: "darwin",
		selfCheckImpl: () => ({ ok: true }),
		uiHotUpdateImpl: () => {
			const err = new Error("EBUSY") as NodeJS.ErrnoException;
			err.code = "EBUSY";
			throw err;
		},
	});
	await expect(darwinHandlers["updates.applyHotUpdate"]?.()).rejects.toThrow("EBUSY");
	expect(darwinEvents.some((e) => e.type === "update_progress" && e.stage === "error")).toBe(true);

	const winNetEvents: DroneEvent[] = [];
	const winNetHandlers = createUpdateHandlers(makeHostCtx(workDir, winNetEvents), {
		env: {
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots-win-net"),
		},
		platform: "win32",
		fetchImpl: async (url, init) => {
			if (url.endsWith("drone-ui-bundle-0.42.2.tar.gz")) {
				const err = new Error("socket access denied") as NodeJS.ErrnoException;
				err.code = "EACCES";
				throw err;
			}
			return fetch(url, init);
		},
		selfCheckImpl: () => ({ ok: true }),
	});
	await expect(winNetHandlers["updates.applyHotUpdate"]?.()).rejects.toThrow("socket access denied");
	expect(winNetEvents.some((e) => e.type === "update_progress" && e.stage === "error")).toBe(true);
});

it("hardens --self-check env sanitization and rejects malformed or spoofed JSON payloads", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-selfcheck-env-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));

	const envCheckScript = [
		'import { createHash } from "node:crypto";',
		'import { readFileSync } from "node:fs";',
		'import { fileURLToPath } from "node:url";',
		'const forbidden = ["NODE_OPTIONS","NODE_PATH","LD_PRELOAD","DYLD_INSERT_LIBRARIES","UV_USE_IO_URING","DRONE_NSH_DEV_SKIP_HASH"];',
		'for (const k of forbidden) { if (Object.hasOwn(process.env, k)) { console.error("LEAK:" + k); process.exit(3); } }',
		'const sha = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");',
		'process.stdout.write(JSON.stringify({ ok: true, mode: "packaged", entrySha256: sha }) + "\\n");',
	].join("\n");
	const envDir = join(workDir, "env-ok");
	await mkdir(envDir, { recursive: true });
	await writeFile(join(envDir, "nsh-host.mjs"), envCheckScript, "utf8");
	const poisonedEnv: NodeJS.ProcessEnv = {
		HOME: workDir,
		NODE_OPTIONS: "--inspect",
		NODE_PATH: "/evil/path",
		LD_PRELOAD: "/evil.so",
		DYLD_INSERT_LIBRARIES: "/evil.dylib",
		UV_USE_IO_URING: "1",
		DRONE_NSH_DEV_SKIP_HASH: "1",
	};
	expect(runSlotSelfCheck(envDir, makeSelfCheckManifest(envCheckScript), poisonedEnv)).toEqual({ ok: true });

	const badPayloads = [
		'process.stdout.write("null\\n");',
		'process.stdout.write("[1,2]\\n");',
		'process.stdout.write("log line\\n{\\"ok\\":true,\\"mode\\":\\"packaged\\"}\\n");',
		'process.stdout.write(\'{"__proto__":{"ok":true},"ok":true,"mode":"packaged","entrySha256":"\' + process.env.DRONE_NSH_HOST_SHA256 + \'"}\\n\');',
		'process.stdout.write(JSON.stringify({ ok: true, mode: "packaged", entrySha256: process.env.DRONE_NSH_HOST_SHA256.toUpperCase() }) + "\\n");',
		'process.stdout.write(JSON.stringify({ ok: true, mode: "development", entrySha256: process.env.DRONE_NSH_HOST_SHA256 }) + "\\n");',
	];
	for (const [idx, script] of badPayloads.entries()) {
		const dir = join(workDir, `bad-${idx}`);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "nsh-host.mjs"), script, "utf8");
		expect(runSlotSelfCheck(dir, makeSelfCheckManifest(script)).ok).toBe(false);
	}
});

it("enforces SIGKILL timeout, blocks dangling symlink entries, and restores existing slot on failure", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-selfcheck-sigkill-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));

	if (process.platform !== "win32") {
		const sigtermIgnoreDir = join(workDir, "ignore-sigterm");
		await mkdir(sigtermIgnoreDir, { recursive: true });
		const ignoreScript = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);\n';
		await writeFile(join(sigtermIgnoreDir, "nsh-host.mjs"), ignoreScript, "utf8");
		expect(
			runSlotSelfCheck(sigtermIgnoreDir, makeSelfCheckManifest(ignoreScript), process.env, 120),
		).toMatchObject({ ok: false, reason: expect.stringContaining("timed out") });

		const danglingDir = join(workDir, "dangling");
		await mkdir(danglingDir, { recursive: true });
		await symlink(join(workDir, "nonexistent.mjs"), join(danglingDir, "nsh-host.mjs"));
		const omittedEntryManifest = {
			schemaVersion: 1 as const,
			version: "0.42.2",
			seq: 42_002,
			keyId: "v1",
			publishedAt: "2026-12-22T00:00:00.000Z",
			minShellVersion: "0.42.1",
			bundle: { filename: "x.tgz", sha256: "a".repeat(64), bytes: 1 },
			notes: "",
		};
		expect(runSlotSelfCheck(danglingDir, omittedEntryManifest)).toMatchObject({
			ok: false,
			reason: expect.stringContaining("non-symlink"),
		});
	}

	const { privatePem } = makeTestKeyPair();
	const slotId = "0.42.2-12345678";
	const slotsDir = join(workDir, "restore-slots");
	const existingSlot = join(slotsDir, "slots", slotId);
	await mkdir(existingSlot, { recursive: true });
	await writeFile(join(existingSlot, "sentinel.txt"), "keep-me", "utf8");
	const tgz = makeSingleFileTarGz("host/index.mjs", "new");
	const pkg = signHotManifest("0.42.2", 42_002, tgz, privatePem, "0.42.1");
	const parsedManifest = JSON.parse(pkg.rawManifest.toString("utf8"));
	const failedApply = applyHotUpdateToSlot({
		slotsDir,
		slotId,
		manifest: parsedManifest,
		rawManifestBytes: pkg.rawManifest,
		sigBase64: pkg.sigBase64,
		tarballBytes: tgz,
		selfCheck: () => ({ ok: false, reason: "boom" }),
	});
	expect(failedApply).toMatchObject({ ok: false, rolledBack: true, reason: "boom" });
	expect(await readFile(join(existingSlot, "sentinel.txt"), "utf8")).toBe("keep-me");
});
