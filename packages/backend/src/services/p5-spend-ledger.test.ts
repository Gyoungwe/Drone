import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { JsonStore, JsonStoreCorruptedError } from "../json-store";
import { createDefaultStorageRegistry } from "../storage/registry";
import type { Usage } from "./p5-spend-ledger";
import { createP5SpendLedger, P5_SPEND_STORAGE } from "./p5-spend-ledger";

const metered = { workspaceId: "workspace-1", metered: true };
const known: Usage = {
	state: "known",
	metered: true,
	inputTokens: 6,
	outputTokens: 3,
	cost: null,
};
const unknown: Usage = {
	state: "unknown",
	metered: true,
	inputTokens: null,
	outputTokens: null,
	cost: null,
};

function fixture(limit: number | "default" | undefined) {
	const dir = mkdtempSync(join(tmpdir(), "drone-p5-spend-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "p5-spend-ledger.json");
	const clock = { now: new Date("2026-11-18T23:59:59+08:00") };
	const limits = new Map([
		["workspace-1", limit],
		["workspace-2", limit],
	]);
	const open = () =>
		createP5SpendLedger({
			path,
			clock: () => clock.now,
			localDayKey: (date) => new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10),
			limitFor: (workspaceId) => limits.get(workspaceId),
		});
	return { path, clock, limits, open };
}

it("matches the registered private spend ledger storage descriptor", () => {
	const agentDir = "/tmp/drone-agent";
	const registry = createDefaultStorageRegistry({ agentDir });
	expect(registry.assertRegistered("agent-p5-spend-ledger")).toEqual({
		...P5_SPEND_STORAGE,
		path: join(agentDir, "drone", "p5-spend-ledger.json"),
	});
});

it("counts both token fields without cost, records overshoot, and denies new items across reopen", async () => {
	const { open, limits } = fixture(10);
	const ledger = open();
	expect(await ledger.check(metered)).toBe("allowed");
	await ledger.record({ workspaceId: metered.workspaceId, ...known });
	expect(await ledger.check(metered)).toBe("allowed");
	await ledger.record({ workspaceId: metered.workspaceId, ...known });
	expect(await open().check(metered)).toBe("denied");
	limits.set(metered.workspaceId, 18);
	expect(await open().check(metered)).toBe("denied");
	limits.set(metered.workspaceId, 19);
	expect(await open().check(metered)).toBe("allowed");
});

it("always allows unmetered items and ignores both known and unknown unmetered usage", async () => {
	const { open, limits } = fixture(undefined);
	const ledger = open();
	const unmetered = { ...metered, metered: false };
	expect(await ledger.check(unmetered)).toBe("allowed");
	await ledger.record({ workspaceId: metered.workspaceId, ...known, metered: false });
	await ledger.record({ workspaceId: metered.workspaceId, ...unknown, metered: false });
	limits.set(metered.workspaceId, 1);
	expect(await open().check(metered)).toBe("allowed");
	await ledger.record({ workspaceId: metered.workspaceId, ...known });
	expect(await ledger.check(unmetered)).toBe("allowed");
});

it("persists unknown usage as a workspace-day denial without inventing tokens", async () => {
	const { open, clock } = fixture(10);
	const ledger = open();
	await ledger.record({ workspaceId: metered.workspaceId, ...unknown });
	await ledger.record({ workspaceId: metered.workspaceId, ...known });
	expect(await open().check(metered)).toBe("denied");
	expect(await ledger.check({ ...metered, metered: false })).toBe("allowed");
	expect(await ledger.check({ ...metered, workspaceId: "workspace-2" })).toBe("allowed");
	clock.now = new Date("2026-11-19T00:00:00+08:00");
	expect(await open().check(metered)).toBe("allowed");
});

it.each(["{", "{}", '[{"tokens":-1}]'])(
	"denies corrupted storage without overwriting it: %s",
	async (contents) => {
		const { open, path } = fixture(10);
		const disk = new JsonStore<string>({
			path,
			storageId: P5_SPEND_STORAGE.id,
			defaultValue: () => "missing",
			serialize: () => contents,
			parse: (text) => text,
		});
		await disk.write(contents);
		expect(await open().check(metered)).toBe("denied");
		expect(await open().check({ ...metered, metered: false })).toBe("allowed");
		await expect(open().record({ workspaceId: metered.workspaceId, ...known })).rejects.toBeInstanceOf(
			JsonStoreCorruptedError,
		);
		expect(await disk.read()).toBe(`${contents}\n`);
	},
);

it("denies missing and zero limits and reads each workspace's current setting", async () => {
	const { open, limits } = fixture(undefined);
	const ledger = open();
	expect(await ledger.check(metered)).toBe("denied");
	limits.set(metered.workspaceId, 0);
	expect(await ledger.check(metered)).toBe("denied");
	limits.set("workspace-2", 9);
	expect(await ledger.check({ ...metered, workspaceId: "workspace-2" })).toBe("allowed");
	await ledger.record({ workspaceId: "workspace-2", ...known });
	expect(await ledger.check({ ...metered, workspaceId: "workspace-2" })).toBe("denied");
	limits.set(metered.workspaceId, 1);
	expect(await ledger.check(metered)).toBe("allowed");
});

it("resets exhausted tokens at local midnight while the UTC date stays unchanged", async () => {
	const { open, clock } = fixture(9);
	const ledger = open();
	await ledger.record({ workspaceId: metered.workspaceId, ...known });
	expect(await ledger.check(metered)).toBe("denied");
	const utcDay = clock.now.toISOString().slice(0, 10);
	clock.now = new Date("2026-11-19T00:00:00+08:00");
	expect(clock.now.toISOString().slice(0, 10)).toBe(utcDay);
	expect(await open().check(metered)).toBe("allowed");
	await ledger.record({ workspaceId: metered.workspaceId, ...known });
	expect(await open().check(metered)).toBe("denied");
});

it("retains every concurrent record across ledger instances sharing one path", async () => {
	const { open, limits } = fixture(180);
	const first = open();
	const second = open();
	await Promise.all(
		Array.from({ length: 20 }, (_, index) =>
			(index % 2 === 0 ? first : second).record({ workspaceId: metered.workspaceId, ...known }),
		),
	);
	expect(await open().check(metered)).toBe("denied");
	limits.set(metered.workspaceId, 181);
	expect(await open().check(metered)).toBe("allowed");
});

it("persists only workspace-day totals, item counts and the unknown flag", async () => {
	const { open, path } = fixture(10);
	await open().record({ workspaceId: metered.workspaceId, ...unknown });
	await open().record({ workspaceId: metered.workspaceId, ...known });
	const disk = new JsonStore<unknown>({ path, storageId: P5_SPEND_STORAGE.id, defaultValue: () => null });
	expect(await disk.read()).toEqual([
		{
			workspaceId: "workspace-1",
			dayKey: "2026-11-18",
			tokens: 9,
			items: 2,
			unknownUsage: true,
			inputTokens: 6,
			outputTokens: 3,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		},
	]);
});

it("counts non-negative integer totals without imposing an extra numeric cap", async () => {
	const { open } = fixture(2 ** 53 + 2);
	await open().record({ workspaceId: metered.workspaceId, ...known, inputTokens: 2 ** 53, outputTokens: 0 });
	expect(await open().check(metered)).toBe("allowed");
});

it.each([{ tokens: 10 }, { unknownUsage: true }])(
	"denies duplicate workspace-day rows that could hide exhaustion or unknown usage: %j",
	async (override) => {
		const { open, path } = fixture(10);
		const empty = {
			workspaceId: "workspace-1",
			dayKey: "2026-11-18",
			tokens: 0,
			items: 0,
			unknownUsage: false,
		};
		const disk = new JsonStore<unknown>({ path, storageId: P5_SPEND_STORAGE.id, defaultValue: () => null });
		await disk.write([empty, { ...empty, ...override }]);
		expect(await open().check(metered)).toBe("denied");
		expect(await disk.read()).toEqual([empty, { ...empty, ...override }]);
	},
);

it("records cache reads separately without counting them and counts cache writes", async () => {
	const { open, path } = fixture(10);
	await open().record({
		...known,
		workspaceId: metered.workspaceId,
		cacheReadTokens: 1_000_000,
		cacheWriteTokens: null,
	});
	expect(await open().check(metered)).toBe("allowed");
	await open().record({
		...known,
		workspaceId: metered.workspaceId,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: null,
		cacheWriteTokens: 1,
	});
	expect(await open().check(metered)).toBe("denied");
	const disk = new JsonStore<unknown>({ path, storageId: P5_SPEND_STORAGE.id, defaultValue: () => null });
	expect(await disk.read()).toEqual([
		{
			workspaceId: "workspace-1",
			dayKey: "2026-11-18",
			tokens: 10,
			items: 2,
			unknownUsage: false,
			inputTokens: 6,
			outputTokens: 3,
			cacheReadTokens: 1_000_000,
			cacheWriteTokens: 1,
		},
	]);
});

it("denies the next metered item exactly at the explicit 10M default", async () => {
	const { open } = fixture("default");
	expect(await open().check(metered)).toBe("allowed");
	await open().record({
		...known,
		workspaceId: metered.workspaceId,
		inputTokens: 4_000_000,
		outputTokens: 3_000_000,
		cacheReadTokens: 50_000_000,
		cacheWriteTokens: 2_999_999,
	});
	expect(await open().check(metered)).toBe("allowed");
	await open().record({
		...known,
		workspaceId: metered.workspaceId,
		inputTokens: 0,
		outputTokens: 0,
		cacheWriteTokens: 1,
	});
	expect(await open().check(metered)).toBe("denied");
	expect(await open().check({ ...metered, metered: false })).toBe("allowed");
});

it("loads pre-T150 ledger totals as already counted and retains them when adding cache usage", async () => {
	const { open, path } = fixture(10);
	const disk = new JsonStore<unknown>({ path, storageId: P5_SPEND_STORAGE.id, defaultValue: () => null });
	const legacy = {
		workspaceId: "workspace-1",
		dayKey: "2026-11-18",
		tokens: 9,
		items: 1,
		unknownUsage: false,
	};
	await disk.write([legacy]);
	expect(await open().check(metered)).toBe("allowed");
	await open().record({
		...known,
		workspaceId: metered.workspaceId,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 100,
		cacheWriteTokens: 1,
	});
	expect(await open().check(metered)).toBe("denied");
	expect(await disk.read()).toEqual([
		{
			...legacy,
			tokens: 10,
			items: 2,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 100,
			cacheWriteTokens: 1,
		},
	]);
});

it("records available fields of unknown usage while stopping the workspace-day", async () => {
	const { open, path } = fixture(10);
	await open().record({
		...unknown,
		workspaceId: metered.workspaceId,
		inputTokens: 6,
		cacheReadTokens: 100,
		cacheWriteTokens: 4,
	});
	expect(await open().check(metered)).toBe("denied");
	const disk = new JsonStore<unknown>({ path, storageId: P5_SPEND_STORAGE.id, defaultValue: () => null });
	expect(await disk.read()).toEqual([
		{
			workspaceId: "workspace-1",
			dayKey: "2026-11-18",
			tokens: 10,
			items: 1,
			unknownUsage: true,
			inputTokens: 6,
			outputTokens: 0,
			cacheReadTokens: 100,
			cacheWriteTokens: 4,
		},
	]);
});

it("reports zero with no entry for the current local day", async () => {
	const { open, clock } = fixture(10);
	const ledger = open();
	const emptyDay = { tokens: 0, unknownUsage: false };
	await expect(ledger.today(metered.workspaceId)).resolves.toStrictEqual(emptyDay);
	await ledger.record({ ...known, workspaceId: metered.workspaceId });
	clock.now = new Date("2026-11-19T00:00:00+08:00");
	await expect(ledger.today(metered.workspaceId)).resolves.toStrictEqual(emptyDay);
});

it("waits for pending records and reports the same total that check enforces", async () => {
	const { open } = fixture(10);
	const ledger = open();
	await ledger.record({ ...known, workspaceId: metered.workspaceId, cacheReadTokens: 100 });
	expect(await ledger.check(metered)).toBe("allowed");
	const [, day] = await Promise.all([
		ledger.record({
			...known,
			workspaceId: metered.workspaceId,
			inputTokens: 0,
			outputTokens: 0,
			cacheWriteTokens: 1,
		}),
		open().today(metered.workspaceId),
	]);
	expect(day).toStrictEqual({ tokens: 10, unknownUsage: false });
	expect(await ledger.check(metered)).toBe("denied");
});

it("reports unknown usage without losing the counted tokens", async () => {
	const { open } = fixture(10);
	const ledger = open();
	await ledger.record({ ...known, workspaceId: metered.workspaceId });
	await ledger.record({ ...unknown, workspaceId: metered.workspaceId });
	await expect(ledger.today(metered.workspaceId)).resolves.toStrictEqual({ tokens: 9, unknownUsage: true });
});

it("rejects a current-day read when the ledger is corrupt", async () => {
	const { path, open } = fixture(10);
	writeFileSync(path, "{");
	await expect(open().today(metered.workspaceId)).rejects.toBeInstanceOf(JsonStoreCorruptedError);
});

it("does not create or rewrite the ledger file on read-only check() and today() calls", async () => {
	const { path, open } = fixture(10);
	const ledger = open();
	expect(await ledger.check(metered)).toBe("allowed");
	expect(await ledger.today(metered.workspaceId)).toStrictEqual({ tokens: 0, unknownUsage: false });
	expect(existsSync(path)).toBe(false);

	await ledger.record({ ...known, workspaceId: metered.workspaceId });
	const past = new Date("2020-01-01T00:00:00.000Z");
	utimesSync(path, past, past);
	const before = statSync(path);

	expect(await ledger.check(metered)).toBe("allowed");
	expect(await ledger.today(metered.workspaceId)).toStrictEqual({ tokens: 9, unknownUsage: false });

	const after = statSync(path);
	expect(after.mtimeMs).toBe(before.mtimeMs);
	expect(after.ino).toBe(before.ino);
});
