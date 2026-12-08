import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	listeners: {} as Record<string, (value: any) => void>,
	subscribeCounts: { health: 0, job: 0, log: 0 } as Record<string, number>,
	throwOnLogSubscribe: false,
	listHosts: vi.fn(async () => []),
	getHealthSnapshot: vi.fn(async () => ({ checkedAt: "now", hosts: [] })),
	listJobs: vi.fn(async () => []),
}));

const subscribe = (name: string) => (handler: (value: any) => void) => {
	if (name === "log" && mocks.throwOnLogSubscribe) throw new Error("log subscribe boom");
	mocks.subscribeCounts[name] = (mocks.subscribeCounts[name] ?? 0) + 1;
	mocks.listeners[name] = handler;
	return () => {
		delete mocks.listeners[name];
	};
};

vi.mock("../api", () => ({
	getPi: () => ({
		listHosts: mocks.listHosts,
		getHealthSnapshot: mocks.getHealthSnapshot,
		listJobs: mocks.listJobs,
		onHealthChanged: subscribe("health"),
		onJobUpdated: subscribe("job"),
		onLogChunk: subscribe("log"),
	}),
}));

import { useComputeStore } from "./compute";

describe("compute store", () => {
	beforeEach(() => {
		for (const key of Object.keys(mocks.listeners)) delete mocks.listeners[key];
		mocks.subscribeCounts.health = 0;
		mocks.subscribeCounts.job = 0;
		mocks.subscribeCounts.log = 0;
		mocks.throwOnLogSubscribe = false;
		mocks.listHosts.mockReset().mockResolvedValue([]);
		mocks.getHealthSnapshot.mockReset().mockResolvedValue({ checkedAt: "now", hosts: [] });
		mocks.listJobs.mockReset().mockResolvedValue([]);
		useComputeStore.setState({
			hosts: [],
			health: null,
			jobs: [],
			logsByJob: {},
			loading: false,
			error: null,
			initialized: false,
		});
	});

	it("subscribes once and folds health/job/log events into stable state", () => {
		const dispose = useComputeStore.getState().init();
		expect(useComputeStore.getState().initialized).toBe(true);
		mocks.listeners.job?.({
			id: "job-1",
			hostId: "host-1",
			state: "running",
			budget: { coreHours: 1, wallMinutes: 1, diskBytes: 0 },
			artifacts: [],
			updatedAt: "now",
		});
		mocks.listeners.log?.({ jobId: "job-1", cursor: "1", text: "one", truncated: false, at: "now" });
		mocks.listeners.log?.({ jobId: "job-1", cursor: "2", text: "two", truncated: false, at: "now" });
		expect(useComputeStore.getState().jobs).toHaveLength(1);
		expect(useComputeStore.getState().logsByJob["job-1"]?.text).toBe("onetwo");
		dispose();
		expect(useComputeStore.getState().initialized).toBe(false);
		expect(mocks.listeners.job).toBeUndefined();
	});

	it("keeps stale hosts when a refresh fails", async () => {
		useComputeStore.setState({ hosts: [{ id: "host-1" } as any] });
		mocks.listHosts.mockRejectedValueOnce(new Error("offline"));
		await useComputeStore.getState().refresh();
		expect(useComputeStore.getState().hosts).toEqual([{ id: "host-1" }]);
		expect(useComputeStore.getState().error).toBe("offline");
	});
});

describe("compute store lifecycle & LRU", () => {
	beforeEach(() => {
		for (const key of Object.keys(mocks.listeners)) delete mocks.listeners[key];
		mocks.subscribeCounts.health = 0;
		mocks.subscribeCounts.job = 0;
		mocks.subscribeCounts.log = 0;
		mocks.throwOnLogSubscribe = false;
		useComputeStore.setState({ logsByJob: {}, initialized: false });
	});

	it("ref-counts concurrent mounts, rolls back partial subscriptions on error, and evicts LRU numeric job logs", () => {
		mocks.throwOnLogSubscribe = true;
		expect(() => useComputeStore.getState().init()).toThrow("log subscribe boom");
		expect(useComputeStore.getState().initialized).toBe(false);
		expect(mocks.listeners.health).toBeUndefined();
		expect(mocks.listeners.job).toBeUndefined();

		mocks.throwOnLogSubscribe = false;
		const d1 = useComputeStore.getState().init();
		const d2 = useComputeStore.getState().init();
		expect(mocks.subscribeCounts).toEqual({ health: 2, job: 2, log: 1 });
		d1();
		d1();
		expect(useComputeStore.getState().initialized).toBe(true);
		expect(mocks.listeners.log).toBeDefined();

		for (let i = 1001; i <= 1016; i += 1) {
			mocks.listeners.log?.({ jobId: String(i), cursor: "1", text: `log-${i}`, truncated: false, at: "now" });
		}
		// Touch numeric key "1001" so it becomes MRU; inserting "1017" must evict "1002", not "1001".
		mocks.listeners.log?.({ jobId: "1001", cursor: "2", text: "+", truncated: false, at: "now" });
		mocks.listeners.log?.({ jobId: "1017", cursor: "1", text: "log-1017", truncated: false, at: "now" });
		const logs = useComputeStore.getState().logsByJob;
		expect(Object.keys(logs)).toHaveLength(16);
		expect(logs["1001"]?.text).toBe("log-1001+");
		expect(logs["1002"]).toBeUndefined();
		expect(logs["1017"]?.text).toBe("log-1017");

		d2();
		expect(useComputeStore.getState().initialized).toBe(false);
		expect(mocks.listeners.log).toBeUndefined();
	});
});
