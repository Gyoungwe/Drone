import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HostIntervals, type IntervalJob, type ScheduleInterval } from "../src/dispatch/ticker";
import { DailyDiscoveryService } from "../src/services/daily-discovery";
import { KnowledgeMaintenanceService } from "../src/services/knowledge-maintenance";

// T663 block 12 / acceptance 10: daily discovery and knowledge maintenance no longer start their own
// timers; they register with the dispatch service's interval table. Same first delay and interval as
// base (one minute then hourly for discovery, hourly for maintenance); the 24-hour check stays inside
// each service. The table stops with the app and checks once when the computer wakes up.

const HOUR = 60 * 60 * 1000;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
});

it("runs a job after its first delay, then every interval; wake-up ticks at once; stop clears it", async () => {
	vi.useFakeTimers();
	const intervals = new HostIntervals();
	const tick = vi.fn();
	intervals.every({ firstDelayMs: 60_000, intervalMs: HOUR, tick });
	await vi.advanceTimersByTimeAsync(59_999);
	expect(tick).toHaveBeenCalledTimes(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(tick).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(HOUR - 60_000);
	expect(tick).toHaveBeenCalledTimes(2);
	intervals.resume();
	expect(tick).toHaveBeenCalledTimes(3);
	intervals.stop();
	await vi.advanceTimersByTimeAsync(5 * HOUR);
	intervals.resume();
	expect(tick).toHaveBeenCalledTimes(3);
});

async function services() {
	const dir = await mkdtemp(join(tmpdir(), "drone-dispatch-ticker-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const discovery = new DailyDiscoveryService({
		path: join(dir, "daily-discovery.json"),
		operations: { systemPrompt: "s", buildMessage: () => "m", parseIdeas: () => [] },
		context: async () => ({ bound: false, fresh: [], related: [] }),
		saveIdea: async () => ({ path: "x.md" }),
		complete: async () => "[]",
		notify: () => undefined,
	});
	const maintenance = new KnowledgeMaintenanceService({
		path: join(dir, "knowledge-maintenance.json"),
		maintenance: {
			planMaintenance: () => [],
			runMaintenance: async () => ({ processed: 0, modelCalls: 0, results: [] }),
		},
		readOverview: async () => ({}),
		readNote: async () => ({}),
		complete: async () => "",
	});
	return { discovery, maintenance };
}

it("both services register with the host table using base timings and leave it on dispose", async () => {
	const { discovery, maintenance } = await services();
	const intervals = new HostIntervals();
	const jobs: IntervalJob[] = [];
	const record: ScheduleInterval = (job) => {
		jobs.push(job);
		return intervals.every(job);
	};
	cleanups.push(() => intervals.stop());
	discovery.start(record);
	discovery.start(record);
	maintenance.start("/tmp/project", record);
	expect(jobs.map(({ firstDelayMs, intervalMs }) => ({ firstDelayMs, intervalMs }))).toEqual([
		{ firstDelayMs: 60_000, intervalMs: HOUR },
		{ firstDelayMs: undefined, intervalMs: HOUR },
	]);
	// A wake-up tick goes through the service's own 24-hour check.
	const due = vi.spyOn(discovery, "runIfDue");
	intervals.resume();
	expect(due).toHaveBeenCalledOnce();
	await due.mock.results[0]?.value;
	await maintenance.whenIdle();
	discovery.dispose();
	maintenance.dispose();
	intervals.resume();
	expect(due).toHaveBeenCalledOnce();
});
