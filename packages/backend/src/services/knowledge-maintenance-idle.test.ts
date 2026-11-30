import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as waitImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type KnowledgeMaintenanceOperations, KnowledgeMaintenanceService } from "./knowledge-maintenance";

const MINUTE = 60 * 1000;

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const oneItem: KnowledgeMaintenanceOperations = {
	planMaintenance: () => [{ id: "item-0", kind: "missing-topic", path: "Library/Papers/a.md" }],
	async runMaintenance(items, ports) {
		for (const item of items) await ports.setTopic(item.path, await ports.complete("topic"));
		return {
			startedAt: new Date().toISOString(),
			processed: items.length,
			modelCalls: items.length,
			items: [],
		};
	},
};

async function gatedService(complete: () => Promise<string>) {
	const root = await mkdtemp(join(tmpdir(), "knowledge-maintenance-idle-"));
	const entered = deferred();
	const gate = deferred();
	const service = new KnowledgeMaintenanceService({
		path: join(root, "state.json"),
		maintenance: oneItem,
		readOverview: async () => ({ binding: { revision: 1 } }),
		readGraph: async () => ({ nodes: [], edges: [] }),
		readNote: async () => ({ text: "# Note" }),
		complete,
		setTopic: async () => {
			entered.resolve();
			await gate.promise;
		},
	});
	await service.saveSettings({ enabled: true, maxItems: 5, dailyLimit: 20 });
	return { root, service, entered, gate };
}

describe("KnowledgeMaintenanceService.whenIdle", () => {
	const cleanup: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const step of cleanup.splice(0)) await step();
		vi.useRealTimers();
	});

	// T652: the debounce test used to poll a fixed number of turns; a slow state write outlived the
	// polls, and the test then removed the directory under the in-flight rename (ENOENT).
	it("settles only after a debounced run has been persisted, however long the run takes", async () => {
		vi.useFakeTimers({ now: new Date("2026-10-21T00:00:00.000Z") });
		const { root, service, entered, gate } = await gatedService(async () => "Stable topic");
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		service.notifyContentChanged(root);
		await vi.advanceTimersByTimeAsync(10 * MINUTE);
		await entered.promise;

		let idle = false;
		const settled = service.whenIdle().then(() => {
			idle = true;
		});
		for (let turn = 0; turn < 200; turn++) await waitImmediate();
		expect(idle).toBe(false);

		gate.resolve();
		await settled;
		expect(await service.getRuns()).toHaveLength(1);
		expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		service.dispose();
	});

	it("settles without rejecting when a triggered run fails", async () => {
		vi.useFakeTimers({ now: new Date("2026-10-21T00:00:00.000Z") });
		const { root, service } = await gatedService(async () => {
			throw new Error("model unavailable");
		});
		cleanup.push(() => rm(root, { recursive: true, force: true }));
		service.notifyContentChanged(root);
		await vi.advanceTimersByTimeAsync(10 * MINUTE);
		await expect(service.whenIdle()).resolves.toBeUndefined();
		expect(await service.getRuns()).toEqual([]);
		service.dispose();
	});
});
