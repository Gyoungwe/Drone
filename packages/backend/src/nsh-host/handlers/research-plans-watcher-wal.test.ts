import { EventEmitter } from "node:events";
import { chmodSync, type FSWatcher, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { DroneEvent, ResearchPlanUpdatedEvent } from "../types";
import * as researchPlans from "./research-plans";
import { createResearchPlansWatcher } from "./research-plans-watcher";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function seedWalPlanDb(dbPath: string, projectDir: string): void {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec(`
			PRAGMA journal_mode=WAL;
			CREATE TABLE plans (
				plan_id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, title TEXT NOT NULL, plan_hash TEXT NOT NULL,
				status TEXT NOT NULL, root_budget_limit REAL NOT NULL, root_budget_used REAL NOT NULL,
				project_dir TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
			);
			CREATE TABLE tickets (
				plan_id TEXT NOT NULL, ticket_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
				rework_round INTEGER NOT NULL, max_rework_rounds INTEGER NOT NULL, blind_visibility TEXT NOT NULL,
				tainted INTEGER NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
				PRIMARY KEY (plan_id, ticket_id)
			);
		`);
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"plan-live",
			"swarm-live",
			"Initial WAL Plan",
			"a".repeat(64),
			"active",
			10000,
			500,
			projectDir,
			"2026-12-25T01:00:00Z",
			"2026-12-25T01:05:00Z",
		);
	} finally {
		db.close();
	}
}

function makeSilentWatch(closedWatchers: number[]): typeof import("node:fs").watch {
	return (() => {
		const emitter = new EventEmitter() as FSWatcher;
		emitter.close = () => {
			closedWatchers.push(1);
		};
		emitter.unref = () => emitter;
		return emitter;
	}) as unknown as typeof import("node:fs").watch;
}

it("detects SQLite WAL writes via fallback poll when fs.watch misses events and clears interval on stop", async () => {
	const root = mkdtempSync(join(tmpdir(), "drone-swarm-wal-fallback-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const storeDir = join(agentDir, "pi-bots");
	mkdirSync(storeDir, { recursive: true });
	const dbPath = join(storeDir, "plans.sqlite");
	seedWalPlanDb(dbPath, root);

	const closedWatchers: number[] = [];
	const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
	const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
	const events: ResearchPlanUpdatedEvent[] = [];
	const watcher = createResearchPlansWatcher({
		agentDir,
		debounceMs: 20,
		pollMs: 40,
		watchFn: makeSilentWatch(closedWatchers),
		emitEvent: (ev: DroneEvent) => {
			if (ev.type === "researchPlan.updated") events.push(ev);
		},
	});
	watcher.start();
	const pollHandle = setIntervalSpy.mock.results.at(-1)?.value;
	expect(pollHandle).toBeDefined();

	const db = new DatabaseSync(dbPath);
	try {
		await new Promise((r) => setTimeout(r, 90));
		expect(events).toHaveLength(0);
		db.prepare("UPDATE plans SET title = ?, updated_at = ? WHERE plan_id = ?").run(
			"Updated Via WAL",
			"2026-12-25T02:00:00Z",
			"plan-live",
		);
		await waitForCondition(() => events.some((ev) => ev.plan.title === "Updated Via WAL"));
		const countAfterWal = events.length;
		await new Promise((r) => setTimeout(r, 120));
		expect(events).toHaveLength(countAfterWal);
	} finally {
		watcher.stop();
		expect(clearIntervalSpy).toHaveBeenCalledWith(pollHandle);
		expect(closedWatchers.length).toBeGreaterThan(0);
		db.prepare("UPDATE plans SET title = ?, updated_at = ? WHERE plan_id = ?").run(
			"After Stop Should Not Emit",
			"2026-12-25T03:00:00Z",
			"plan-live",
		);
		await new Promise((r) => setTimeout(r, 100));
		expect(events.some((ev) => ev.plan.title === "After Stop Should Not Emit")).toBe(false);
		db.close();
		setIntervalSpy.mockRestore();
		clearIntervalSpy.mockRestore();
	}
});

function makeTrackingWatch(watchedPaths: string[], closedWatchers: string[]): typeof import("node:fs").watch {
	return ((target: string) => {
		watchedPaths.push(target);
		const emitter = new EventEmitter() as FSWatcher;
		emitter.close = () => {
			closedWatchers.push(target);
		};
		emitter.unref = () => emitter;
		return emitter;
	}) as unknown as typeof import("node:fs").watch;
}

function setupWalStore(prefix: string) {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const storeDir = join(agentDir, "pi-bots");
	mkdirSync(storeDir, { recursive: true });
	const dbPath = join(storeDir, "plans.sqlite");
	seedWalPlanDb(dbPath, root);
	return { root, agentDir, storeDir, dbPath };
}

it("avoids SQLite reads when unchanged and rebinds direct WAL watcher on inode replacement", async () => {
	const { root, agentDir, dbPath } = setupWalStore("drone-swarm-wal-rebind-");
	const isWalPath = (p: string) => p.endsWith("plans.sqlite-wal");
	const [watchedPaths, closedWatchers] = [[] as string[], [] as string[]];
	const loadSpy = vi.spyOn(researchPlans, "loadAllPlansChecked");
	const events: ResearchPlanUpdatedEvent[] = [];
	const watcher = createResearchPlansWatcher({
		agentDir,
		debounceMs: 15,
		pollMs: 30,
		watchFn: makeTrackingWatch(watchedPaths, closedWatchers),
		emitEvent: (ev: DroneEvent) => {
			if (ev.type === "researchPlan.updated") events.push(ev);
		},
	});
	watcher.start();
	let db1: DatabaseSync | undefined;
	let db2: DatabaseSync | undefined;
	try {
		await waitForCondition(() => loadSpy.mock.calls.length === 1);
		await new Promise((r) => setTimeout(r, 130));
		expect(loadSpy).toHaveBeenCalledTimes(1);

		db1 = new DatabaseSync(dbPath);
		db1
			.prepare("UPDATE plans SET title = ?, updated_at = ? WHERE plan_id = ?")
			.run("WAL Gen 1", "2026-12-25T03:00:00Z", "plan-live");
		await waitForCondition(() => events.some((ev) => ev.plan.title === "WAL Gen 1"));
		const loadsAfterGen1 = loadSpy.mock.calls.length;
		await new Promise((r) => setTimeout(r, 120));
		expect(loadSpy).toHaveBeenCalledTimes(loadsAfterGen1);

		db1.close();
		db1 = undefined;
		await new Promise((r) => setTimeout(r, 70));
		db2 = new DatabaseSync(dbPath);
		db2
			.prepare("UPDATE plans SET title = ?, updated_at = ? WHERE plan_id = ?")
			.run("WAL Gen 2 New Inode", "2026-12-25T03:30:00Z", "plan-live");
		await waitForCondition(() => watchedPaths.filter(isWalPath).length >= 2);
		expect(closedWatchers.filter(isWalPath).length).toBeGreaterThanOrEqual(1);
		await waitForCondition(() => events.some((ev) => ev.plan.title === "WAL Gen 2 New Inode"));
		expect(root).toBeTruthy();
	} finally {
		db1?.close();
		db2?.close();
		watcher.stop();
		loadSpy.mockRestore();
	}
});

it("survives EACCES during poll without unhandled rejection and honors re-entrant stop inside emitEvent", async () => {
	const { root, agentDir, storeDir, dbPath } = setupWalStore("drone-swarm-wal-stop-");
	const events: ResearchPlanUpdatedEvent[] = [];
	const watcher = createResearchPlansWatcher({
		agentDir,
		debounceMs: 15,
		pollMs: 30,
		watchFn: makeSilentWatch([]),
		emitEvent: (ev: DroneEvent) => {
			if (ev.type === "researchPlan.updated") {
				events.push(ev);
				watcher.stop();
			}
		},
	});
	watcher.start();
	const db = new DatabaseSync(dbPath);
	try {
		await new Promise((r) => setTimeout(r, 70));
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			chmodSync(storeDir, 0o000);
			await new Promise((r) => setTimeout(r, 80));
			chmodSync(storeDir, 0o755);
		}
		db.prepare("UPDATE plans SET title = ?, updated_at = ? WHERE plan_id = ?").run(
			"Trigger Reentrant Stop",
			"2026-12-25T04:00:00Z",
			"plan-live",
		);
		db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
			"plan-second",
			"swarm-2",
			"Should Not Emit After Stop",
			"b".repeat(64),
			"active",
			1000,
			0,
			root,
			"2026-12-25T04:00:00Z",
			"2026-12-25T04:00:00Z",
		);
		await waitForCondition(() => events.length === 1);
		await new Promise((r) => setTimeout(r, 80));
		expect(events).toHaveLength(1);
	} finally {
		if (process.platform !== "win32") {
			try {
				chmodSync(storeDir, 0o755);
			} catch {
				// Ignore cleanup chmod error.
			}
		}
		watcher.stop();
		db.close();
	}
});
