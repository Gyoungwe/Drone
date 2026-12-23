import { createHash, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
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
	return Buffer.from(gzipSync(Buffer.concat(chunks)));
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

it("B1-1: never rolls back committed slot or state.json when post-commit backup cleanup throws", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-b11-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem } = makeTestKeyPair();
	const slotId = "0.42.2-deadbeef";
	const slotsDir = join(workDir, "slots-root");
	const existingSlot = join(slotsDir, "slots", slotId);
	await mkdir(existingSlot, { recursive: true });
	await writeFile(join(existingSlot, "old.txt"), "old-content", "utf8");
	const tgz = makeSingleFileTarGz("host/index.mjs", "new-committed-content");
	const pkg = signHotManifest("0.42.2", 42_002, tgz, privatePem, "0.42.1");
	const manifest = JSON.parse(pkg.rawManifest.toString("utf8"));

	const res = applyHotUpdateToSlot({
		slotsDir,
		slotId,
		manifest,
		rawManifestBytes: pkg.rawManifest,
		sigBase64: pkg.sigBase64,
		tarballBytes: tgz,
		selfCheck: () => ({ ok: true }),
		cleanupBackup: () => {
			throw new Error("EBUSY backup cleanup failure");
		},
	});
	expect(res.ok).toBe(true);
	expect(readHotSlotsState(slotsDir)).toMatchObject({ activeSlot: slotId, activeVersion: "0.42.2" });
	expect(await readFile(join(existingSlot, "host/index.mjs"), "utf8")).toBe("new-committed-content");
});

it("B1-2: restores UI backup and emits error progress when slots path preparation fails", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-b12-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const uiDir = join(workDir, "Resources", "nsh");
	await mkdir(uiDir, { recursive: true });
	await writeFile(join(uiDir, "bundle.nshc"), "ORIGINAL_UI", "utf8");
	await writeFile(join(uiDir, "app.json"), '{"v":1}', "utf8");
	await writeFile(join(uiDir, "capabilities.json"), "{}", "utf8");
	// Create a regular file where `<slotsDir>/slots` directory must be created.
	const slotsDir = join(workDir, "slots-root");
	await mkdir(slotsDir, { recursive: true });
	await writeFile(join(slotsDir, "slots"), "not-a-directory", "utf8");

	const { privatePem, publicPem } = makeTestKeyPair();
	const coreTgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const uiTgz = makeUiTarGz("NEW_UI_BYTES");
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
			bundleSha256: sha256("NEW_UI_BYTES"),
		},
		notes: "b1-2",
	};
	const rawManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const sigBase64 = sign(null, rawManifest, privatePem).toString("base64");
	const baseUrl = await startLoopback(
		new Map([
			["/nsh-core-manifest.json", rawManifest],
			["/nsh-core-manifest.sig", Buffer.from(`${sigBase64}\n`, "utf8")],
			["/drone-nsh-core-0.42.2.tgz", coreTgz],
			["/drone-ui-bundle-0.42.2.tar.gz", uiTgz],
		]),
		onTestFinished,
	);
	const events: DroneEvent[] = [];
	const handlers = createUpdateHandlers(makeHostCtx(workDir, events), {
		env: {
			DRONE_SHELL_VERSION: "0.42.1",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: slotsDir,
			DRONE_NSH_UI_DIR: uiDir,
		},
		platform: "darwin",
	});
	await expect(handlers["updates.applyHotUpdate"]?.()).rejects.toMatchObject({
		code: "UPDATE_APPLY_FAILED",
	});
	expect(await readFile(join(uiDir, "bundle.nshc"), "utf8")).toBe("ORIGINAL_UI");
	expect(events.some((e) => e.type === "update_progress" && e.stage === "error")).toBe(true);
});

it("B1-3: rejects missing nsh-host.mjs, fractional timeoutMs, and raw env values with newlines", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-b13-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const omittedManifest = {
		schemaVersion: 1 as const,
		version: "0.42.2",
		seq: 42_002,
		keyId: "v1",
		publishedAt: "2026-12-22T00:00:00.000Z",
		minShellVersion: "0.42.1",
		bundle: { filename: "x.tgz", sha256: "a".repeat(64), bytes: 1 },
		notes: "",
	};
	expect(runSlotSelfCheck(workDir, omittedManifest)).toMatchObject({
		ok: false,
		reason: expect.stringContaining("missing required entry"),
	});
	const okEntry = [
		'import { createHash } from "node:crypto";',
		'import { readFileSync, realpathSync } from "node:fs";',
		'import { fileURLToPath } from "node:url";',
		'const sha = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");',
		"if (!process.env.HOME || realpathSync(process.env.HOME) !== realpathSync(process.cwd())) process.exit(4);",
		'process.stdout.write(JSON.stringify({ ok: true, mode: "packaged", entrySha256: sha }) + "\\n");',
	].join("\n");
	await writeFile(join(workDir, "nsh-host.mjs"), okEntry, "utf8");
	const fullManifest = { ...omittedManifest, entry: "nsh-host.mjs" as const, entrySha256: sha256(okEntry) };
	expect(runSlotSelfCheck(workDir, fullManifest, process.env, 0.5)).toMatchObject({
		ok: false,
		reason: expect.stringContaining("timeoutMs"),
	});
	// HOME containing trailing newline must be rejected BEFORE trim, falling back to slotDir (cwd).
	expect(runSlotSelfCheck(workDir, fullManifest, { HOME: "/evil/home\n" })).toEqual({ ok: true });
});

it("B2: treats present manifest with empty or whitespace signature on loopback as verificationFailed", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-b2-emptysig-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const pkg = signHotManifest("0.42.2", 42_002, tgz, privatePem, "0.42.1");
	for (const badSig of ["", "   \n"]) {
		const baseUrl = await startLoopback(
			new Map([
				["/nsh-core-manifest.json", pkg.rawManifest],
				["/nsh-core-manifest.sig", Buffer.from(badSig, "utf8")],
			]),
			onTestFinished,
		);
		const handlers = createUpdateHandlers(makeHostCtx(workDir), {
			env: {
				DRONE_SHELL_VERSION: "0.42.0",
				DRONE_UPDATE_BASE_URL: baseUrl,
				DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
				DRONE_UPDATE_STATE_DIR: join(workDir, `slots-${badSig.length}`),
				DRONE_INSTALL_METHOD: "homebrew-cask",
			},
			platform: "darwin",
		});
		const res = (await handlers["updates.check"]?.()) as UpdateCheckResult;
		expect(res).toMatchObject({
			verified: false,
			updateAvailable: false,
			hotUpdateAvailable: false,
			homebrewUpgradeAvailable: false,
			shellUpgradeRequired: false,
		});
	}
});

it("N1-1: rejects updates.upgradeHomebrew RPC on dmg-portable without invoking brew", async ({
	onTestFinished,
}) => {
	if (process.platform === "win32") return;
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-n11-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const marker = join(workDir, "brew-ran");
	const fakeBrew = join(workDir, "fake-brew.sh");
	await writeFile(fakeBrew, `#!/bin/sh\necho ran > "${marker}"\n`, "utf8");
	await chmod(fakeBrew, 0o755);
	const handlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: {
			DRONE_SHELL_VERSION: "0.42.0",
			DRONE_INSTALL_METHOD: "dmg-portable",
			DRONE_HOMEBREW_TEST_BIN: fakeBrew,
			DRONE_UPDATE_STATE_DIR: join(workDir, "slots"),
		},
		platform: "darwin",
	});
	await expect(handlers["updates.upgradeHomebrew"]?.()).rejects.toMatchObject({
		code: "HOMEBREW_UNAVAILABLE",
	});
	await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});
