import { createHash, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	makeSingleFileTarGz,
	makeTestKeyPair,
	signHotManifest,
} from "../../../test/helpers/updates-test-helpers";
import { NSH_HOT_MANIFEST_FILENAME, NSH_HOT_MANIFEST_SIG_FILENAME } from "../nsh-updater-crypto";
import { DEFAULT_LATEST_DOWNLOAD_BASE_URL, DEFAULT_LATEST_WEB_RELEASE_URL } from "../nsh-updater-release";
import { readHotSlotsState, writeHotSlotsStateAtomic } from "../nsh-updater-slots";
import type { NshHostContext, UpdateCheckResult } from "../types";
import { createUpdateHandlers } from "./updates";
import { TRUSTED_RELEASES_LATEST_URL } from "./updates-policy";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function makeHostCtx(workDir: string): NshHostContext {
	return {
		backend: {},
		agentDir: workDir,
		defaultCwd: workDir,
		workspaceRoots: new Set([workDir]),
		emitEvent: () => undefined,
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

it("B1: returns verified=true and shellUpgradeRequired=true for validly signed incompatible shell and blocks applyHotUpdate", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-b1-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const pkg = signHotManifest("0.42.1", 42_001, tgz, privatePem, "0.42.1");
	const baseUrl = await startLoopback(
		new Map([
			["/nsh-core-manifest.json", pkg.rawManifest],
			["/nsh-core-manifest.sig", Buffer.from(`${pkg.sigBase64}\n`, "utf8")],
			[`/${pkg.filename}`, tgz],
		]),
		onTestFinished,
	);
	const slotsDir = join(workDir, "slots");
	const handlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: {
			DRONE_SHELL_VERSION: "0.42.0",
			DRONE_UPDATE_BASE_URL: baseUrl,
			DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
			DRONE_UPDATE_STATE_DIR: slotsDir,
			DRONE_INSTALL_METHOD: "dmg-portable",
		},
		platform: "darwin",
	});
	const expected = {
		verified: true,
		hotUpdateAvailable: false,
		shellUpgradeRequired: true,
		minShellVersion: "0.42.1",
		latestVersion: "0.42.1",
		updateAvailable: true,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.42.1",
		downloadUrl: "https://github.com/Gyoungwe/Drone/releases/download/v0.42.1/drone-mac-arm64.dmg",
	};
	const checked = (await handlers["updates.check"]?.()) as UpdateCheckResult;
	expect(checked).toMatchObject(expected);
	expect(checked.reason).toContain("0.42.0");
	expect(checked.reason).toContain("0.42.1");
	expect(readHotSlotsState(slotsDir).lastCheckResult).toMatchObject(expected);
	await expect(handlers["updates.applyHotUpdate"]?.()).rejects.toMatchObject({
		code: "UPDATE_NOT_AVAILABLE",
	});
});

it("B2: exposes cold-upgrade official URLs when stable release has no hot manifest (404 fallback)", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-b2-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const slotsDir = join(workDir, "slots");
	const handlers = createUpdateHandlers(makeHostCtx(workDir), {
		env: { DRONE_SHELL_VERSION: "0.42.0", DRONE_UPDATE_STATE_DIR: slotsDir },
		platform: "win32",
		fetchImpl: async (url) => {
			if (
				url === `${DEFAULT_LATEST_DOWNLOAD_BASE_URL}/${NSH_HOT_MANIFEST_FILENAME}` ||
				url === `${DEFAULT_LATEST_DOWNLOAD_BASE_URL}/${NSH_HOT_MANIFEST_SIG_FILENAME}`
			) {
				return new Response("Not Found", { status: 404 });
			}
			if (url === DEFAULT_LATEST_WEB_RELEASE_URL) {
				return new Response(null, {
					status: 302,
					headers: { location: "https://github.com/Gyoungwe/Drone/releases/tag/v0.42.1" },
				});
			}
			return new Response("Not Found", { status: 404 });
		},
	});
	const expected = {
		verified: false,
		hotUpdateAvailable: false,
		shellUpgradeRequired: false,
		minShellVersion: null,
		updateAvailable: true,
		latestVersion: "0.42.1",
		assetBytes: null,
		latestSeq: null,
		latestCommitSha: null,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.42.1",
		downloadUrl: "https://github.com/Gyoungwe/Drone/releases/download/v0.42.1/drone-windows-x64.zip",
	};
	expect(await handlers["updates.check"]?.()).toMatchObject(expected);
	expect(readHotSlotsState(slotsDir).lastCheckResult).toMatchObject(expected);
});

function makeWrongChannelFiles(privatePem: string, tgz: Buffer) {
	const raw = Buffer.from(
		`${JSON.stringify(
			{
				schemaVersion: 1,
				version: "0.42.2",
				seq: 42_002,
				keyId: "v1",
				publishedAt: "2026-12-22T00:00:00.000Z",
				minShellVersion: "0.42.1",
				channel: "rolling",
				bundle: {
					filename: "drone-nsh-core-0.42.2.tgz",
					sha256: sha256(tgz),
					bytes: tgz.byteLength,
				},
				notes: "wrong channel",
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	return { raw, sig: sign(null, raw, privatePem).toString("base64") };
}

it("keeps all upgrade flags false on invalid-signature, invalid-manifest, rollback, and channel mismatch", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-i559-neg-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const validPkg = signHotManifest("0.42.2", 42_002, tgz, privatePem, "0.42.1");
	const wrongChannel = makeWrongChannelFiles(privatePem, tgz);
	const cases = [
		{
			name: "invalid-signature",
			raw: Buffer.from(validPkg.rawManifest.toString("utf8").replace("0.42.2", "9.9.9"), "utf8"),
			sig: validPkg.sigBase64,
			highWaterSeq: 0,
		},
		{
			name: "invalid-manifest",
			raw: Buffer.from("{not-json", "utf8"),
			sig: validPkg.sigBase64,
			highWaterSeq: 0,
		},
		{ name: "rollback", raw: validPkg.rawManifest, sig: validPkg.sigBase64, highWaterSeq: 42_002 },
		{ name: "channel-mismatch", raw: wrongChannel.raw, sig: wrongChannel.sig, highWaterSeq: 0 },
	];
	for (const tc of cases) {
		const slotsDir = join(workDir, `slots-${tc.name}`);
		writeHotSlotsStateAtomic(slotsDir, {
			...readHotSlotsState(slotsDir),
			channel: "stable",
			highWaterSeq: tc.highWaterSeq,
		});
		const baseUrl = await startLoopback(
			new Map([
				["/nsh-core-manifest.json", tc.raw],
				["/nsh-core-manifest.sig", Buffer.from(`${tc.sig}\n`, "utf8")],
			]),
			onTestFinished,
		);
		const handlers = createUpdateHandlers(makeHostCtx(workDir), {
			env: {
				DRONE_SHELL_VERSION: "0.42.0",
				DRONE_UPDATE_BASE_URL: baseUrl,
				DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
				DRONE_UPDATE_STATE_DIR: slotsDir,
				DRONE_INSTALL_METHOD: "homebrew-cask",
			},
			platform: "darwin",
		});
		expect(await handlers["updates.check"]?.(), tc.name).toMatchObject({
			verified: false,
			updateAvailable: false,
			hotUpdateAvailable: false,
			shellUpgradeRequired: false,
			homebrewUpgradeAvailable: false,
			minShellVersion: null,
			releaseUrl: TRUSTED_RELEASES_LATEST_URL,
			downloadUrl: TRUSTED_RELEASES_LATEST_URL,
		});
	}
});
