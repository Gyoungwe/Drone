import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	DroneEvent,
	UpdateStateChangedEvent,
	UpdateStatusSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import {
	makeSingleFileTarGz,
	makeTestKeyPair,
	signHotManifest,
} from "../../../test/helpers/updates-test-helpers";
import { readHotSlotsState, resolveHotSlotsDir } from "../nsh-updater-slots";
import type { NshHostContext } from "../types";
import { createUpdateHandlers, startBackgroundUpdateScheduler } from "./updates";
import { createUpdateScheduler, INITIAL_AUTO_UPDATE_DELAY_MS } from "./updates-scheduler";

async function startFixtureServer(
	files: Map<string, Buffer>,
	onTestFinished: (fn: () => void | Promise<void>) => void,
) {
	const server = createServer((req, res) => {
		const buf = files.get(req.url ?? "");
		if (!buf) {
			res.statusCode = 404;
			res.end("not found");
			return;
		}
		res.statusCode = 200;
		res.setHeader("content-length", String(buf.byteLength));
		res.end(buf);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	return (server.address() as AddressInfo).port;
}

it("T2: checks after initial delay, stages verified hot update silently, emits ready(notify=true), and never auto-restarts", async ({
	onTestFinished,
}) => {
	const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-u2-sched-")));
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const { publicPem, privatePem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", 'export const v = "0.43.1";\n');
	const pkg = signHotManifest("0.43.1", 43_001, tgz, privatePem);
	const changelog = JSON.stringify({
		schemaVersion: 1,
		channel: "stable",
		entries: [
			{
				version: "0.43.1",
				publishedAt: "2026-12-25T12:00:00.000Z",
				notesZh: "### 能力增强\n- 后台无感预下载",
				notesEn: "### Enhancements\n- Silent background pre-download",
			},
		],
	});
	const port = await startFixtureServer(
		new Map([
			["/nsh-core-manifest.json", pkg.rawManifest],
			["/nsh-core-manifest.sig", Buffer.from(`${pkg.sigBase64}\n`, "utf8")],
			[`/${pkg.filename}`, tgz],
			["/release-notes.json", Buffer.from(changelog, "utf8")],
		]),
		onTestFinished,
	);
	const events: DroneEvent[] = [];
	const env: NodeJS.ProcessEnv = {
		DRONE_UPDATE_BASE_URL: `http://127.0.0.1:${port}`,
		DRONE_UPDATE_PUBLIC_KEY_PEM: publicPem,
		DRONE_SHELL_VERSION: "0.43.0",
	};
	const ctx: NshHostContext = {
		agentDir: tmp,
		defaultCwd: tmp,
		workspaceRoots: new Set([tmp]),
		backend: {
			sessions: {
				listActiveSessionRuntime: () => [{ sessionId: "sess-1", streaming: true, compacting: false }],
			} as unknown as NshHostContext["backend"]["sessions"],
		},
		emitEvent: (ev) => events.push(ev),
	};
	const scheduler = startBackgroundUpdateScheduler(ctx, {
		env,
		platform: "darwin",
		shellVersion: "0.43.0",
		autoUpdateInitialDelayMs: 30,
		selfCheckImpl: () => ({ ok: true }),
	});
	onTestFinished(() => scheduler.stop());
	await vi.waitFor(() =>
		expect(events.some((e) => e.type === "update_state_changed" && e.stage === "ready")).toBe(true),
	);
	const readyEv = events.find(
		(e): e is UpdateStateChangedEvent => e.type === "update_state_changed" && e.stage === "ready",
	);
	expect(readyEv).toMatchObject({
		notify: true,
		activeSessionsCount: 1,
		runningVersion: "0.43.0",
		version: "0.43.1",
	});
	expect(readyEv?.superseded).toBeUndefined();
	expect(readyEv?.notesZh).toContain("后台无感预下载");
	expect(events.some((e) => e.type === "update_state_changed" && e.stage === "restarting")).toBe(false);
	const slotsDir = resolveHotSlotsDir(tmp, env);
	const persisted = readHotSlotsState(slotsDir);
	expect(existsSync(join(slotsDir, "slots", persisted.activeSlot ?? "", "host", "index.mjs"))).toBe(true);
});

it("T2: persists preferences and skipVersion state", async ({ onTestFinished }) => {
	const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-u2-prefs-")));
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		agentDir: tmp,
		defaultCwd: tmp,
		workspaceRoots: new Set([tmp]),
		backend: {},
		emitEvent: () => undefined,
	};
	const handlers = createUpdateHandlers(ctx, {
		env: { DRONE_SHELL_VERSION: "0.43.0" },
		platform: "darwin",
		shellVersion: "0.43.0",
	});
	const updated = (await handlers["updates.setPreferences"]?.({
		autoDownloadUpdates: false,
		checkInterval: "daily",
	})) as UpdateStatusSnapshot;
	expect(updated.preferences).toEqual({ autoDownloadUpdates: false, checkInterval: "daily" });
	const skipped = (await handlers["updates.skipVersion"]?.({
		version: "0.43.2",
		seq: 43_002,
	})) as UpdateStatusSnapshot;
	expect(skipped).toMatchObject({ skippedVersion: "0.43.2", skippedSeq: 43_002 });
	const cleared = (await handlers["updates.skipVersion"]?.({ clear: true })) as UpdateStatusSnapshot;
	expect(cleared).toMatchObject({ skippedVersion: null, skippedSeq: null });
});

it("T2: backs off silently on background failure and aborts in-flight check on abortActiveDownload", async ({
	onTestFinished,
}) => {
	const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-u2-backoff-")));
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		agentDir: tmp,
		defaultCwd: tmp,
		workspaceRoots: new Set([tmp]),
		backend: {},
		emitEvent: (ev) => events.push(ev),
	};
	const env: NodeJS.ProcessEnv = { DRONE_SHELL_VERSION: "0.43.0" };
	const handlers = createUpdateHandlers(ctx, { env, platform: "darwin", shellVersion: "0.43.0" });
	const diagnostics: string[] = [];
	const sched = createUpdateScheduler({
		ctx,
		env,
		platform: "darwin",
		initialDelayMs: INITIAL_AUTO_UPDATE_DELAY_MS,
		intervalMsOverride: { auto: 1000 },
		backoffStepsMs: [50, 100, 200, 400],
		onDiagnostic: (msg) => diagnostics.push(msg),
		getStatus: () => handlers["updates.status"]?.() as UpdateStatusSnapshot,
		checkUpdate: async () => {
			throw new Error("network unreachable");
		},
		stageHotUpdate: async () => {
			throw new Error("should not stage");
		},
	});
	onTestFinished(() => sched.stop());
	await sched.runOnce();
	expect(diagnostics).toEqual(["network unreachable"]);
	expect(events.some((e) => e.type === "update_state_changed" && e.stage === "error")).toBe(false);

	let releaseHang!: () => void;
	const hang = new Promise<void>((resolve) => {
		releaseHang = resolve;
	});
	let seenAborted = false;
	const abortSched = createUpdateScheduler({
		ctx,
		env,
		platform: "darwin",
		intervalMsOverride: { auto: 1000 },
		getStatus: () => handlers["updates.status"]?.() as UpdateStatusSnapshot,
		checkUpdate: async (signal) => {
			signal.addEventListener("abort", () => {
				seenAborted = true;
				releaseHang();
			});
			await hang;
			throw new Error("aborted");
		},
		stageHotUpdate: async () => {
			throw new Error("never");
		},
	});
	onTestFinished(() => abortSched.stop());
	const runPromise = abortSched.runOnce();
	await Promise.resolve();
	abortSched.abortActiveDownload();
	await runPromise;
	expect(seenAborted).toBe(true);
});
