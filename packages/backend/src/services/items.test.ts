import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { ItemRecord, WaitRecord } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { BotHostRuntime } from "../bots/host-runtime";
import type { PiBotsStoreLibrary } from "../extensions/pi-bots-store";
import { withFileLock } from "../extensions/pi-bots-store-write";
import { ItemsService } from "./items";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-items-service-"));
	tempDirs.push(dir);
	mkdirSync(join(dir, "pi-bots"), { recursive: true });
	return dir;
}

function makeItem(overrides: Partial<ItemRecord> = {}): ItemRecord {
	return {
		id: "item-1",
		projectId: "proj-1",
		title: "Test item",
		doneMeans: "Done",
		status: "in_progress",
		asks: [],
		comments: [],
		linkedSessions: [],
		linkedRuns: [],
		linkedHandoffs: [],
		linkedArtifacts: [],
		version: 1,
		createdAt: "2026-12-16T00:00:00.000Z",
		updatedAt: "2026-12-16T00:00:00.000Z",
		...overrides,
	};
}

function makeWait(overrides: Partial<WaitRecord> = {}): WaitRecord {
	return {
		id: "wait-1",
		itemId: "item-1",
		botId: "compute",
		prompt: "resume compute",
		once: true,
		status: "armed",
		createdAt: "2026-12-16T00:00:00.000Z",
		...overrides,
	};
}

function makeStoreStub(agentDir: string, overrides: Partial<PiBotsStoreLibrary> = {}): PiBotsStoreLibrary {
	const dataDir = join(agentDir, "pi-bots");
	return {
		getPiBotsPaths: () => ({
			agentDir,
			dataDir,
			handoffsDir: join(dataDir, "handoffs"),
			runsFile: join(dataDir, "runs.json"),
			itemsFile: join(dataDir, "items.json"),
			waitsFile: join(dataDir, "waits.json"),
			userAgentsDir: join(agentDir, "agents"),
		}),
		...overrides,
	} as unknown as PiBotsStoreLibrary;
}

function makeRuntime(agentDir: string, store: PiBotsStoreLibrary): BotHostRuntime {
	return {
		agentDir: () => agentDir,
		store: async () => store,
	} as unknown as BotHostRuntime;
}

it("prefers pi-bots public write APIs when exposed by the loaded store", async () => {
	const agentDir = makeAgentDir();
	const closedItem = makeItem({ status: "cancelled", version: 2 });
	const firedWait = makeWait({ status: "fired", firedReason: "manual-trigger" });
	const closeOrDeleteItem = vi.fn(() => ({ found: true, item: closedItem }));
	const cancelArmedWaitsForItem = vi.fn(() => ["wait-1"]);
	const fireWaitNow = vi.fn(() => firedWait);

	const store = makeStoreStub(agentDir, {
		closeOrDeleteItem,
		cancelArmedWaitsForItem,
		fireWaitNow,
	});
	const onWaitCancelled = vi.fn();
	const triggerWaitNow = vi.fn(async () => undefined);
	const service = new ItemsService({
		bots: makeRuntime(agentDir, store),
		sendAnswerCommand: vi.fn(async () => undefined),
		onWaitCancelled,
		triggerWaitNow,
	});

	const closed = await service.closeItem("item-1");
	expect(closed).toEqual(closedItem);
	expect(closeOrDeleteItem).toHaveBeenCalledWith("item-1", agentDir);
	expect(cancelArmedWaitsForItem).toHaveBeenCalledWith("item-1", agentDir);
	expect(onWaitCancelled).toHaveBeenCalledWith("wait-1");

	const fired = await service.triggerWaitNow("wait-1");
	expect(fired).toEqual(firedWait);
	expect(fireWaitNow).toHaveBeenCalledWith("wait-1", "manual-trigger", agentDir);
	expect(triggerWaitNow).toHaveBeenCalledWith(firedWait);
});

it("falls back to O_EXCL locked writes when pi-bots@0.3.2 does not expose write APIs", async () => {
	const agentDir = makeAgentDir();
	const itemsFile = join(agentDir, "pi-bots", "items.json");
	const waitsFile = join(agentDir, "pi-bots", "waits.json");
	writeFileSync(itemsFile, JSON.stringify({ v: 1, items: { "item-1": makeItem() } }));
	writeFileSync(
		waitsFile,
		JSON.stringify({
			v: 1,
			waits: { "wait-1": makeWait(), "wait-2": makeWait({ id: "wait-2", itemId: "other" }) },
		}),
	);

	const store = makeStoreStub(agentDir);
	const onWaitCancelled = vi.fn();
	const triggerWaitNow = vi.fn(async () => undefined);
	const service = new ItemsService({
		bots: makeRuntime(agentDir, store),
		sendAnswerCommand: vi.fn(async () => undefined),
		onWaitCancelled,
		triggerWaitNow,
	});

	const closed = await service.closeItem("item-1");
	expect(closed?.status).toBe("cancelled");
	expect(closed?.version).toBe(2);
	expect(onWaitCancelled).toHaveBeenCalledWith("wait-1");
	expect(existsSync(`${itemsFile}.lock`)).toBe(false);
	expect(existsSync(`${waitsFile}.lock`)).toBe(false);

	const fired = await service.triggerWaitNow("wait-2");
	expect(fired?.status).toBe("fired");
	expect(fired?.firedReason).toBe("manual-trigger");
	expect(triggerWaitNow).toHaveBeenCalledTimes(1);

	await expect(service.triggerWaitNow("wait-2")).rejects.toThrow("wait-not-armed: wait-2 is fired");
});

it("reclaims stale locks from dead processes and verifies token before unlinking", async () => {
	const agentDir = makeAgentDir();
	const target = join(agentDir, "pi-bots", "waits.json");
	const lockPath = `${target}.lock`;
	writeFileSync(
		lockPath,
		JSON.stringify({
			token: "dead-token",
			pid: 999_999_999,
			host: hostname(),
			createdAt: new Date().toISOString(),
		}),
	);

	const result = await withFileLock(
		target,
		async () => {
			const body = JSON.parse(readFileSync(lockPath, "utf8")) as { token: string; pid: number };
			expect(body.token).not.toBe("dead-token");
			expect(body.pid).toBe(process.pid);
			return "ok";
		},
		{ timeoutMs: 1000, staleMs: 30_000, retryDelayMs: 10 },
	);
	expect(result).toBe("ok");
	expect(existsSync(lockPath)).toBe(false);
});

it("rejects symlink lock files, preserves foreign lock tokens, and propagates fn() errors outside acquire retry", async () => {
	const agentDir = makeAgentDir();
	const target = join(agentDir, "pi-bots", "items.json");
	const lockPath = `${target}.lock`;
	const decoy = join(agentDir, "decoy.txt");
	writeFileSync(decoy, "do-not-touch");
	symlinkSync(decoy, lockPath, "file");

	await expect(
		withFileLock(target, async () => "never", { timeoutMs: 200, staleMs: 0, retryDelayMs: 5 }),
	).rejects.toThrow(/Unsafe lock/);
	expect(readFileSync(decoy, "utf8")).toBe("do-not-touch");
	rmSync(lockPath, { force: true });

	// fn() error must propagate immediately without being swallowed or retried.
	let calls = 0;
	await expect(
		withFileLock(target, async () => {
			calls += 1;
			const err = new Error("callback boom") as NodeJS.ErrnoException;
			err.code = "EEXIST";
			throw err;
		}),
	).rejects.toThrow("callback boom");
	expect(calls).toBe(1);
	expect(existsSync(lockPath)).toBe(false);

	// If another owner replaces the lock file while fn runs, release must NOT unlink the new owner's lock.
	const foreignBody = JSON.stringify({
		token: "foreign-owner-token",
		pid: process.pid,
		host: hostname(),
		createdAt: new Date().toISOString(),
	});
	await withFileLock(target, async () => {
		rmSync(lockPath, { force: true });
		writeFileSync(lockPath, foreignBody);
	});
	expect(readFileSync(lockPath, "utf8")).toBe(foreignBody);
	rmSync(lockPath, { force: true });
});
