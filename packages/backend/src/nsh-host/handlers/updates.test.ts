import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
	makeSingleFileTarGz,
	makeTestKeyPair,
	signHotManifest,
} from "../../../test/helpers/updates-test-helpers";
import { PUBLIC_KEYS, resolveHotUpdatePublicKeys, verifyNshHotManifest } from "../nsh-updater-crypto";
import { readHotSlotsState, rollbackHotSlot } from "../nsh-updater-slots";
import type { DroneEvent, NshHostContext, UpdateCheckResult, UpdateStatusSnapshot } from "../types";
import { createUpdateHandlers } from "./updates";

it("locks production PUBLIC_KEYS on non-loopback URLs and allows test PEM only on loopback", () => {
	const { publicPem: testPem } = makeTestKeyPair();
	const env = { DRONE_UPDATE_PUBLIC_KEY_PEM: testPem };
	expect(resolveHotUpdatePublicKeys(undefined, env)).toBe(PUBLIC_KEYS);
	expect(resolveHotUpdatePublicKeys("https://github.com/Gyoungwe/Drone", env)).toBe(PUBLIC_KEYS);
	expect(resolveHotUpdatePublicKeys("http://evil.example.com:8080", env)).toBe(PUBLIC_KEYS);
	expect(resolveHotUpdatePublicKeys("http://127.0.0.1:43199", env).v1).toBe(testPem.trim());
	expect(resolveHotUpdatePublicKeys("http://localhost:43199", env).v1).toBe(testPem.trim());
});

async function setupLoopbackFixture(
	onTestFinished: (fn: () => Promise<void>) => void,
	onRequest?: (url: string) => Promise<void> | void,
) {
	const workDir = await mkdtemp(join(tmpdir(), "drone-updates-e2e-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const agentDir = join(workDir, "agent");
	const slotsDir = join(workDir, "hot-slots");
	await mkdir(agentDir, { recursive: true });
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz1 = makeSingleFileTarGz("host/index.mjs", 'export const v = "0.40.2";\n');
	const pkg1 = signHotManifest("0.40.2", 40_002, tgz1, privatePem);
	const files = new Map<string, Buffer>([
		["/nsh-core-manifest.json", pkg1.rawManifest],
		["/nsh-core-manifest.sig", Buffer.from(`${pkg1.sigBase64}\n`, "utf8")],
		[`/${pkg1.filename}`, tgz1],
	]);
	const server = createServer((req, res) => {
		const url = req.url ?? "";
		void Promise.resolve(onRequest?.(url)).then(() => {
			const payload = files.get(url);
			res.writeHead(payload ? 200 : 404);
			res.end(payload ?? "not found");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: workDir,
		workspaceRoots: new Set([workDir]),
		emitEvent: (ev) => events.push(ev),
	};
	const env: NodeJS.ProcessEnv = {
		DRONE_SHELL_VERSION: "0.40.1",
		DRONE_UPDATE_BASE_URL: baseUrl,
		DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
		DRONE_UPDATE_STATE_DIR: slotsDir,
		DRONE_INSTALL_METHOD: "homebrew-cask",
	};
	const handlers = createUpdateHandlers(ctx, {
		env,
		platform: "darwin",
		selfCheckImpl: () => ({ ok: true }),
	});
	const call = (m: string) =>
		handlers[m] ? handlers[m]() : Promise.reject(new Error(`Missing handler: ${m}`));
	return { call, events, files, privatePem, slotsDir, tgz1 };
}

it("completes Ed25519 check -> applyHotUpdate -> slot switch -> status refresh -> anti-rollback -> rollback", async ({
	onTestFinished,
}) => {
	const { call, events, files, privatePem, slotsDir, tgz1 } = await setupLoopbackFixture(onTestFinished);
	const before = (await call("updates.status")) as UpdateStatusSnapshot;
	expect(before).toMatchObject({ currentVersion: "0.40.1", activeSlot: null, highWaterSeq: 0 });

	const checked = (await call("updates.check")) as UpdateCheckResult;
	expect(checked).toMatchObject({
		currentVersion: "0.40.1",
		latestVersion: "0.40.2",
		updateAvailable: true,
		hotUpdateAvailable: true,
		verified: true,
		assetBytes: tgz1.byteLength,
		releaseNotes: "Release 0.40.2",
	});

	expect(await call("updates.applyHotUpdate")).toMatchObject({
		ok: true,
		previousVersion: "0.40.1",
		activeVersion: "0.40.2",
		highWaterSeq: 40_002,
		restartRecommended: true,
	});
	expect(events.some((e) => e.type === "update_progress" && e.stage === "done")).toBe(true);

	const after = (await call("updates.status")) as UpdateStatusSnapshot;
	expect(after).toMatchObject({ currentVersion: "0.40.2", highWaterSeq: 40_002, restartRecommended: true });
	expect(after.activeSlot).toMatch(/^0\.40\.2-/);
	const extracted = await readFile(join(slotsDir, "slots", after.activeSlot ?? "", "host/index.mjs"), "utf8");
	expect(extracted).toContain("0.40.2");

	const replayCheck = (await call("updates.check")) as UpdateCheckResult;
	expect(replayCheck.verified).toBe(false);
	expect(replayCheck.reason).toContain("highWaterSeq");

	const tgz2 = makeSingleFileTarGz("host/index.mjs", 'export const v = "0.40.3";\n');
	const pkg2 = signHotManifest("0.40.3", 40_003, tgz2, privatePem);
	files.set("/nsh-core-manifest.json", pkg2.rawManifest);
	files.set("/nsh-core-manifest.sig", Buffer.from(`${pkg2.sigBase64}\n`, "utf8"));
	files.set(`/${pkg2.filename}`, tgz2);
	await call("updates.applyHotUpdate");
	expect(readHotSlotsState(slotsDir)).toMatchObject({
		activeVersion: "0.40.3",
		previousSlot: after.activeSlot,
	});
	expect(rollbackHotSlot(slotsDir)).toMatchObject({ activeVersion: "0.40.2", activeSlot: after.activeSlot });
});

it("preserves applied slot and highWaterSeq when a slow updates.check completes after applyHotUpdate", async ({
	onTestFinished,
}) => {
	let blockFirst = true;
	let onManifestBlocked!: () => void;
	let releaseSlowCheck!: () => void;
	const manifestEntered = new Promise<void>((r) => {
		onManifestBlocked = r;
	});
	const slowCheckGate = new Promise<void>((r) => {
		releaseSlowCheck = r;
	});
	const { call, slotsDir } = await setupLoopbackFixture(onTestFinished, async (url) => {
		if (url === "/nsh-core-manifest.json" && blockFirst) {
			blockFirst = false;
			onManifestBlocked();
			await slowCheckGate;
		}
	});
	const slowCheckPromise = call("updates.check") as Promise<UpdateCheckResult>;
	await manifestEntered;
	const applied = (await call("updates.applyHotUpdate")) as {
		ok: boolean;
		activeSlot: string | null;
		activeVersion: string;
		highWaterSeq: number;
	};
	expect(applied).toMatchObject({ ok: true, activeVersion: "0.40.2", highWaterSeq: 40_002 });
	expect(applied.activeSlot).toMatch(/^0\.40\.2-/);
	releaseSlowCheck();
	expect(await slowCheckPromise).toMatchObject({ currentVersion: "0.40.2", hotUpdateAvailable: false });
	const persisted = readHotSlotsState(slotsDir);
	expect(persisted).toMatchObject({
		activeSlot: applied.activeSlot,
		activeVersion: "0.40.2",
		highWaterSeq: 40_002,
	});
	expect(persisted.lastCheckedAt).toBeTruthy();
	expect(await call("updates.status")).toMatchObject({
		currentVersion: "0.40.2",
		activeSlot: applied.activeSlot,
		highWaterSeq: 40_002,
	});
});

it("rejects tampered tarball SHA-256 and runs Homebrew upgrade via safe argv array", async ({
	onTestFinished,
}) => {
	const workDir = await mkdtemp(join(tmpdir(), "drone-updates-brew-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const agentDir = join(workDir, "agent");
	await mkdir(agentDir, { recursive: true });

	const { privatePem, publicPem } = makeTestKeyPair();
	const goodTgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const { rawManifest, sigBase64 } = signHotManifest("0.40.5", 40_005, goodTgz, privatePem);

	const badVerify = verifyNshHotManifest(rawManifest, sigBase64, {
		highWaterSeq: 0,
		shellVersion: "0.40.1",
		publicKeys: { v1: publicPem },
		expectedTarballBytes: Buffer.from("tampered-bytes"),
	});
	expect(badVerify.ok).toBe(false);
	if (!badVerify.ok) expect(badVerify.code).toBe("sha256-mismatch");

	const sharedCtx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: workDir,
		workspaceRoots: new Set([workDir]),
		emitEvent: () => undefined,
	};
	if (process.platform !== "win32") {
		const fakeBrew = join(workDir, "fake-brew.sh");
		const brewScript = '#!/bin/sh\n[ "$1" = "list" ] && echo "drone 0.40.2" || echo "ARGS:$*"\n';
		await writeFile(fakeBrew, brewScript, "utf8");
		await chmod(fakeBrew, 0o755);
		const handlers = createUpdateHandlers(sharedCtx, {
			env: {
				DRONE_SHELL_VERSION: "0.40.1",
				DRONE_INSTALL_METHOD: "homebrew-cask",
				DRONE_HOMEBREW_TEST_BIN: fakeBrew,
				DRONE_UPDATE_STATE_DIR: join(workDir, "slots"),
			},
			platform: "darwin",
		});
		const res = (await handlers["updates.upgradeHomebrew"]?.()) as { stdout: string };
		expect(res).toMatchObject({
			ok: true,
			exitCode: 0,
			command: [fakeBrew, "upgrade", "--cask", "gyoungwe/drone/drone"],
			installedVersion: "0.40.2",
		});
		expect(res.stdout).toContain("ARGS:update");
		expect(res.stdout).toContain("ARGS:upgrade --cask gyoungwe/drone/drone");
	}
	const linuxHandlers = createUpdateHandlers(sharedCtx, { env: {}, platform: "linux" });
	await expect(linuxHandlers["updates.upgradeHomebrew"]?.()).rejects.toMatchObject({
		code: "HOMEBREW_UNAVAILABLE",
	});
});

type BuildNshHotUpdateFn = (opts: {
	version: string;
	keyId: string;
	sourceDir: string;
	outDir: string;
	minShellVersion: string;
	notes: string;
	privateKeyPem: string;
}) => { manifestPath: string; sigPath: string; tarballPath: string };

async function setupCliHotUpdateServer(onTestFinished: (fn: () => Promise<void>) => void) {
	const workDir = await mkdtemp(join(tmpdir(), "drone-cli-hot-e2e-"));
	onTestFinished(() => rm(workDir, { recursive: true, force: true }));
	const sourceDir = join(workDir, "src");
	const outDir = join(workDir, "out");
	const slotsDir = join(workDir, "slots");
	await mkdir(sourceDir, { recursive: true });
	const selfCheckHost = [
		'import { createHash } from "node:crypto";',
		'import { readFileSync } from "node:fs";',
		'import { fileURLToPath } from "node:url";',
		'export const hotVersion = "0.40.99";',
		'if (process.argv.includes("--self-check")) {',
		'  const sha = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");',
		'  process.stdout.write(JSON.stringify({ ok: true, mode: "packaged", entrySha256: sha }) + "\\n");',
		"}",
	].join("\n");
	await writeFile(join(sourceDir, "nsh-host.mjs"), selfCheckHost, "utf8");

	const { privatePem: privateKeyPem, publicPem: publicKeyPem } = makeTestKeyPair();

	const builderUrl = new URL("../../../../../scripts/build-nsh-hot-update.mjs", import.meta.url).href;
	const { buildNshHotUpdate } = (await import(builderUrl)) as { buildNshHotUpdate: BuildNshHotUpdateFn };
	const built = buildNshHotUpdate({
		version: "0.40.99",
		keyId: "v1",
		sourceDir,
		outDir,
		minShellVersion: "0.40.0",
		notes: "Signed E2E hot update 0.40.99",
		privateKeyPem,
	});
	const files = new Map<string, Buffer>([
		["/nsh-core-manifest.json", await readFile(built.manifestPath)],
		["/nsh-core-manifest.sig", await readFile(built.sigPath)],
		["/drone-nsh-core-0.40.99.tgz", await readFile(built.tarballPath)],
	]);
	const requestedUrls: string[] = [];
	const server = createServer((req, res) => {
		const url = req.url ?? "";
		requestedUrls.push(url);
		const payload = files.get(url);
		res.writeHead(payload ? 200 : 404);
		res.end(payload ?? "not found");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	let fakeBrew: string | undefined;
	if (process.platform !== "win32") {
		fakeBrew = join(workDir, "fake-brew.sh");
		const cliBrew = '#!/bin/sh\n[ "$1" = "list" ] && echo "drone 0.40.99" || echo "CLI_BREW:$*"\n';
		await writeFile(fakeBrew, cliBrew, "utf8");
		await chmod(fakeBrew, 0o755);
	}
	return { workDir, slotsDir, baseUrl, publicKeyPem, fakeBrew, requestedUrls };
}

function spawnCliRpcClient(env: NodeJS.ProcessEnv, cwd: string) {
	const child = spawn(
		process.execPath,
		[
			"--disable-sigusr1",
			"--import",
			new URL("../../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url).href,
			fileURLToPath(new URL("../cli.ts", import.meta.url)),
		],
		{ cwd, env },
	);
	const closed = once(child, "close");
	let logs = "";
	child.stderr.on("data", (chunk) => {
		logs += chunk;
	});
	const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	let nextId = 1;
	const rpc = async (method: string, args: unknown[] = []) => {
		const id = `req-${nextId++}`;
		child.stdin.write(`${JSON.stringify({ type: "invoke", id, method, args })}\n`);
		for (;;) {
			const next = await frames.next();
			if (next.done) throw new Error(`cli.ts closed early: ${logs}`);
			const msg = JSON.parse(next.value) as Record<string, unknown>;
			if (msg.type === "result" && msg.id === id) {
				if (!msg.ok) throw new Error(`${String(msg.code)}: ${String(msg.error)}`);
				return msg.data;
			}
		}
	};
	return { child, closed, frames, rpc, getLogs: () => logs };
}

it("runs real cli.ts process E2E hot-update with buildNshHotUpdate over loopback HTTP", async ({
	onTestFinished,
}) => {
	const { workDir, slotsDir, baseUrl, publicKeyPem, fakeBrew, requestedUrls } =
		await setupCliHotUpdateServer(onTestFinished);
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: workDir,
		DRONE_SHELL_VERSION: "0.40.1",
		DRONE_INSTALL_METHOD: "homebrew-cask",
		DRONE_UPDATE_BASE_URL: baseUrl,
		DRONE_UPDATE_PUBLIC_KEY_PEM: publicKeyPem,
		DRONE_UPDATE_STATE_DIR: slotsDir,
		...(fakeBrew ? { DRONE_HOMEBREW_TEST_BIN: fakeBrew } : {}),
	};
	const { child, closed, frames, rpc, getLogs } = spawnCliRpcClient(env, workDir);
	try {
		const hello = { type: "hello", protocolVersion: 1, lastSeq: 0, clientInfo: { name: "e2e" } };
		child.stdin.write(`${JSON.stringify(hello)}\n`);
		const welcome = JSON.parse((await frames.next()).value ?? "null") as { type?: string };
		expect(welcome.type, getLogs()).toBe("welcome");
		expect(await rpc("updates.status")).toMatchObject({ currentVersion: "0.40.1", activeSlot: null });
		expect(await rpc("updates.check")).toMatchObject({
			currentVersion: "0.40.1",
			latestVersion: "0.40.99",
			verified: true,
			hotUpdateAvailable: true,
		});
		const applied = (await rpc("updates.applyHotUpdate")) as {
			ok: boolean;
			activeVersion: string;
			activeSlot: string | null;
		};
		expect(applied).toMatchObject({ ok: true, activeVersion: "0.40.99" });
		expect(applied.activeSlot).toMatch(/^0\.40\.99-/);
		const after = (await rpc("updates.status")) as UpdateStatusSnapshot;
		expect(after).toMatchObject({ currentVersion: "0.40.99", restartRecommended: true });
		expect(await readFile(join(slotsDir, "slots", after.activeSlot ?? "", "nsh-host.mjs"), "utf8")).toContain(
			"0.40.99",
		);
		expect(requestedUrls).toEqual(
			expect.arrayContaining([
				"/nsh-core-manifest.json",
				"/nsh-core-manifest.sig",
				"/drone-nsh-core-0.40.99.tgz",
			]),
		);
		if (process.platform !== "win32") {
			const brewRes = (await rpc("updates.upgradeHomebrew")) as { ok: boolean; stdout: string };
			expect(brewRes).toMatchObject({ ok: true, exitCode: 0, installedVersion: "0.40.99" });
			expect(brewRes.stdout).toContain("CLI_BREW:update");
			expect(brewRes.stdout).toContain("CLI_BREW:upgrade --cask gyoungwe/drone/drone");
		}
		child.stdin.end();
		expect(await closed).toEqual([0, null]);
	} finally {
		if (child.exitCode === null) child.kill();
		await closed;
	}
}, 25_000);
