import { execFile } from "node:child_process";
import { createHash, sign } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
	DroneEvent,
	InterruptedOnRestartSnapshot,
	UpdateStateChangedEvent,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it } from "vitest";
import { makeSingleFileTarGz, makeTestKeyPair } from "../../../test/helpers/updates-test-helpers";
import {
	applyHotUpdateToSlot,
	readHotSlotsState,
	resolveHotSlotsDir,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import type { NshHostContext } from "../types";
import { createUpdateHandlers, startBackgroundUpdateScheduler } from "./updates";
import {
	captureInterruptedSessionsSnapshot,
	clearInterruptedOnRestartSnapshot,
	readInterruptedOnRestartSnapshot,
	resolveInterruptedOnRestartPath,
} from "./updates-interrupted";
import { buildMacosRelaunchScript, buildWindowsRelaunchScript } from "./updates-restart";

const execFileAsync = promisify(execFile);

function signRollingManifest(seq: number, tgz: Buffer, privateKeyPem: string) {
	const filename = `drone-nsh-core-0.43.0-seq${seq}.tgz`;
	const manifest = {
		schemaVersion: 1 as const,
		version: "0.43.0",
		seq,
		channel: "rolling" as const,
		commitSha: `${seq.toString(16).padStart(12, "0")}`,
		minShellVersion: "0.40.0",
		publishedAt: "2026-12-25T12:00:00.000Z",
		notes: `Rolling #${seq}`,
		keyId: "v1",
		bundle: { filename, bytes: tgz.byteLength, sha256: createHash("sha256").update(tgz).digest("hex") },
	};
	const rawManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	return {
		filename,
		manifest,
		rawManifest,
		sigBase64: sign(null, rawManifest, privateKeyPem).toString("base64"),
	};
}

async function setupSupersedeFixture(onTestFinished: (fn: () => void | Promise<void>) => void) {
	const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-u2-supersede-")));
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const { publicPem, privatePem } = makeTestKeyPair();
	const slotsDir = resolveHotSlotsDir(tmp, {});
	const tgz0 = makeSingleFileTarGz("host/index.mjs", "export const seq = 100;\n");
	const pkg0 = signRollingManifest(100, tgz0, privatePem);
	const slot0Id = "0.43.0-seq100-s0";
	expect(
		applyHotUpdateToSlot({
			slotsDir,
			slotId: slot0Id,
			manifest: pkg0.manifest,
			rawManifestBytes: pkg0.rawManifest,
			sigBase64: pkg0.sigBase64,
			tarballBytes: tgz0,
			selfCheck: () => ({ ok: true }),
		}).ok,
	).toBe(true);
	writeHotSlotsStateAtomic(slotsDir, {
		...readHotSlotsState(slotsDir),
		channel: "rolling",
		lastBootedSlot: slot0Id,
	});
	const files = new Map<string, Buffer>();
	const server = createServer((req, res) => {
		const buf = files.get(req.url ?? "");
		res.statusCode = buf ? 200 : 404;
		res.end(buf);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const port = (server.address() as AddressInfo).port;
	const events: DroneEvent[] = [];
	const env: NodeJS.ProcessEnv = {
		DRONE_ACTIVE_HOT_SLOT: slot0Id,
		DRONE_UPDATE_BASE_URL: `http://127.0.0.1:${port}`,
		DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
		DRONE_SHELL_VERSION: "0.43.0",
	};
	const ctx: NshHostContext = {
		agentDir: tmp,
		defaultCwd: tmp,
		workspaceRoots: new Set([tmp]),
		backend: {},
		emitEvent: (ev) => events.push(ev),
	};
	const publishSeq = (seq: number, entries: Array<{ seq: number; notesZh: string; notesEn: string }>) => {
		const tgz = makeSingleFileTarGz("host/index.mjs", `export const seq = ${seq};\n`);
		const pkg = signRollingManifest(seq, tgz, privatePem);
		files.set("/nsh-core-manifest.json", pkg.rawManifest);
		files.set("/nsh-core-manifest.sig", Buffer.from(`${pkg.sigBase64}\n`, "utf8"));
		files.set(`/${pkg.filename}`, tgz);
		files.set(
			"/hot-changelog.json",
			Buffer.from(
				JSON.stringify({
					entries: entries.map((e) => ({ version: "0.43.0", publishedAt: "2026-12-25T01:00:00Z", ...e })),
				}),
				"utf8",
			),
		);
	};
	return { slotsDir, slot0Id, env, ctx, events, publishSeq };
}

it("T3: conserves runningSlot S0 in previousSlot when superseding SA with SB, cleans orphan SA, and suppresses repeat notify", async ({
	onTestFinished,
}) => {
	const { slotsDir, slot0Id, env, ctx, events, publishSeq } = await setupSupersedeFixture(onTestFinished);
	publishSeq(101, [{ seq: 101, notesZh: "- 改动 A", notesEn: "- Change A" }]);
	const scheduler = startBackgroundUpdateScheduler(ctx, {
		env,
		platform: "darwin",
		shellVersion: "0.43.0",
		autoUpdateInitialDelayMs: 60_000,
		selfCheckImpl: () => ({ ok: true }),
	});
	onTestFinished(() => scheduler.stop());

	await scheduler.runOnce();
	const stateAfterA = readHotSlotsState(slotsDir);
	const slotAId = stateAfterA.activeSlot ?? "";
	expect(slotAId).toContain("seq101");
	expect(stateAfterA.previousSlot).toBe(slot0Id);
	expect(existsSync(join(slotsDir, "slots", slotAId))).toBe(true);

	publishSeq(102, [
		{ seq: 102, notesZh: "- 改动 B", notesEn: "- Change B" },
		{ seq: 101, notesZh: "- 改动 A", notesEn: "- Change A" },
	]);
	await scheduler.runOnce();
	const stateAfterB = readHotSlotsState(slotsDir);
	expect(stateAfterB.activeSlot).toContain("seq102");
	expect(stateAfterB.previousSlot).toBe(slot0Id);
	expect(stateAfterB.rollingHighWaterSeq).toBe(102);
	expect(existsSync(join(slotsDir, "slots", slotAId))).toBe(false);
	expect(existsSync(join(slotsDir, "slots", slot0Id))).toBe(true);

	const readyEvents = events.filter(
		(e): e is UpdateStateChangedEvent => e.type === "update_state_changed" && e.stage === "ready",
	);
	expect(readyEvents).toHaveLength(2);
	expect(readyEvents[0]?.notify).toBe(true);
	expect(readyEvents[1]).toMatchObject({ notify: false, superseded: true });
	expect(readyEvents[1]?.notesZh).toContain("改动 A");
	expect(readyEvents[1]?.notesZh).toContain("改动 B");
});

it("T5: retries macOS open -n until 3rd attempt succeeds, checks PID process name, and includes Windows retry loop", async ({
	onTestFinished,
}) => {
	if (process.platform === "win32") return;
	const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-u2-relaunch-")));
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const countFile = join(tmp, "attempts.txt");
	const mockOpen = join(tmp, "mock-open.sh");
	writeFileSync(
		mockOpen,
		[
			"#!/bin/sh",
			`c=0; [ -f "${countFile}" ] && c=$(cat "${countFile}")`,
			"c=$((c + 1))",
			`echo "$c" > "${countFile}"`,
			'if [ "$c" -lt 3 ]; then',
			'  echo "LSOpenURLsWithRole() failed with error -600" >&2',
			"  exit 1",
			"fi",
			"exit 0",
		].join("\n"),
		"utf8",
	);
	chmodSync(mockOpen, 0o755);

	const script = buildMacosRelaunchScript(mockOpen, "0.05");
	expect(script).toContain("/bin/ps -p");
	expect(script).toContain("sleep 0.2");
	await execFileAsync("/bin/sh", ["-c", script], {
		env: {
			...process.env,
			DRONE_RELAUNCH_PPID: String(process.pid),
			DRONE_RELAUNCH_PROC_MATCH: "DefinitelyNotThisProcessNameXYZ",
			DRONE_RELAUNCH_APP: "/Applications/Drone.app",
		},
	});
	expect(Number(readFileSync(countFile, "utf8").trim())).toBe(3);

	const winScript = buildWindowsRelaunchScript();
	expect(winScript).toContain("ProcessName -like");
	expect(winScript).toContain("Start-Sleep -Milliseconds 200");
	expect(winScript).toContain("attempt -le 3");
});

it("W4-A: captures running sessions with 0600 permissions, sanitizes cwd to workspaceLabel, reads/clears via RPC, and refuses symlinks", async ({
	onTestFinished,
}) => {
	const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-w4a-snap-")));
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		agentDir: tmp,
		defaultCwd: tmp,
		workspaceRoots: new Set([tmp]),
		backend: {
			sessions: {
				listActiveSessionRuntime: () => [
					{
						sessionId: "s-run",
						streaming: true,
						compacting: false,
						runStartedAt: 1700000,
						activeRunId: "r1",
					},
					{ sessionId: "s-idle", streaming: false, compacting: false },
				],
				findSessionMeta: async (id: string) =>
					id === "s-run"
						? ({ name: "AlphaGenome Analysis", cwd: join(tmp, "lab-project") } as never)
						: undefined,
			} as unknown as NshHostContext["backend"]["sessions"],
		},
		emitEvent: (ev) => events.push(ev),
	};
	const handlers = createUpdateHandlers(ctx, { env: {}, platform: "darwin", shellVersion: "0.43.0" });
	expect(await handlers["updates.restartApp"]?.()).toMatchObject({ ok: false, method: "unsupported" });
	expect(readInterruptedOnRestartSnapshot(tmp)).toBeNull();
	expect(events.some((e) => e.type === "update_state_changed" && e.stage === "restarting")).toBe(false);

	await captureInterruptedSessionsSnapshot(ctx, { reason: "update-restart", targetVersion: "0.43.1" });
	const snapPath = resolveInterruptedOnRestartPath(tmp);
	expect(existsSync(snapPath)).toBe(true);
	if (process.platform !== "win32") expect(statSync(snapPath).mode & 0o777).toBe(0o600);
	const loaded = (await handlers[
		"updates.getInterruptedOnRestart"
	]?.()) as InterruptedOnRestartSnapshot | null;
	expect(loaded).toMatchObject({ reason: "update-restart", targetVersion: "0.43.1" });
	expect(loaded?.sessions[0]).toMatchObject({
		sessionId: "s-run",
		title: "AlphaGenome Analysis",
		workspaceLabel: "lab-project",
		streaming: true,
	});
	expect("cwd" in (loaded?.sessions[0] ?? {})).toBe(false);

	expect(await handlers["updates.clearInterruptedOnRestart"]?.()).toEqual({ cleared: true });
	expect(readInterruptedOnRestartSnapshot(tmp)).toBeNull();
	expect(clearInterruptedOnRestartSnapshot(tmp)).toEqual({ cleared: false });

	if (process.platform !== "win32") {
		const decoy = join(tmp, "decoy.json");
		writeFileSync(decoy, "{}", "utf8");
		mkdirSync(join(tmp, "drone", "nsh"), { recursive: true });
		symlinkSync(decoy, snapPath);
		expect(readInterruptedOnRestartSnapshot(tmp)).toBeNull();
		await expect(captureInterruptedSessionsSnapshot(ctx, { reason: "shutdown" })).rejects.toThrow(/symlink/i);
	}
});
