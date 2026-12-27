import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DroneEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import { listMemoryActivity } from "../services/memory-activity-log";
import { listMemoryConflicts } from "../services/memory-conflicts-store";
import { MemorySyncBus } from "../services/memory-sync-bus";
import {
	MAX_SLEEP_HYGIENE_PROJECTS,
	persistSleepHygieneReport,
	SleepHygieneIdleScheduler,
	selectRecentTrustedProjects,
} from "./sleep-hygiene-scheduler";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-sleep-sched-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("scans global + up to 5 recent projects and persists L1/L2 activity + L3 conflicts via onReport", async () => {
	const agentDir = makeTempDir();
	const projects = Array.from({ length: 8 }, (_, i) => join(agentDir, `proj-${i}`));
	const scannedLocations: Array<{ layer: string; projectPath?: string }> = [];
	const events: DroneEvent[] = [];
	const syncBus = new MemorySyncBus((ev) => events.push(ev));

	const scheduler = new SleepHygieneIdleScheduler({
		agentDir,
		isIdle: () => true,
		listProjectCwds: () => projects,
		loadSleepHygiene: async () => ({
			shouldRunSleepHygiene: () => ({ due: true }),
			readSleepHygieneState: () => ({}),
			runSleepHygiene: async (opts) => {
				scannedLocations.push({ layer: opts.location.layer, projectPath: opts.location.projectPath });
				if (opts.location.layer === "global") {
					return {
						undoGroupId: "grp_sleep_1",
						activitySummary: "夜间整理：合并 2 条重复、发现 1 条冲突",
						layer1: { exactDuplicatesFolded: 2, expiredArchived: ["old.md"], foldedGroups: [] },
						autoApplied: [{ mergedFile: "merged.md", archiveIds: ["arc_1"], revisionIds: [11] }],
						conflicts: [
							{
								reason: "touches_locked_rule",
								existingId: "cp_11223344",
								existingText: "Always use Arial",
								existingLocked: true,
								candidateText: "Switch to Times",
								candidateOrigin: "sleep_tidy",
							},
						],
					};
				}
				return { layer1: { exactDuplicatesFolded: 0, expiredArchived: [], foldedGroups: [] } };
			},
		}),
		onReport: (report, ctx) => persistSleepHygieneReport({ agentDir, syncBus }, report, ctx),
	});

	const ran = await scheduler.runIfDue();
	expect(ran).toBe(true);
	// 1 global + max 5 projects = 6 locations total
	expect(scannedLocations).toHaveLength(1 + MAX_SLEEP_HYGIENE_PROJECTS);
	expect(scannedLocations[0]?.layer).toBe("global");

	const activities = listMemoryActivity(agentDir);
	expect(activities).toHaveLength(1);
	expect(activities[0]?.origin).toBe("sleep_tidy");
	expect(activities[0]?.undoGroupId).toBe("grp_sleep_1");

	const conflicts = listMemoryConflicts(agentDir);
	expect(conflicts).toHaveLength(1);
	expect(conflicts[0]?.existingLocked).toBe(true);
	expect(events.some((ev) => ev.type === "memory_ledger_changed")).toBe(true);
});

it("filters recent 7-day trusted projects without duplicate starvation", () => {
	const root = realpathSync(makeTempDir());
	const [p1, p2, pUntrusted, pOld, pLink] = ["p1", "p2", "p-untrusted", "p-old", "p-link"].map((d) =>
		join(root, d),
	) as [string, string, string, string, string];
	for (const d of [p1, p2, pUntrusted, pOld]) mkdirSync(d, { recursive: true });
	symlinkSync(p1, pLink, process.platform === "win32" ? "junction" : undefined);

	const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
	const selected = selectRecentTrustedProjects(
		[
			...Array.from({ length: 6 }, (_, i) => ({ cwd: p1, modifiedAt: nowMs - i * 1_000 })),
			{ cwd: pLink, modifiedAt: nowMs },
			{ cwd: pUntrusted, modifiedAt: nowMs },
			{ cwd: pOld, modifiedAt: nowMs - 8 * 86_400_000 },
			{ cwd: p2, modifiedAt: nowMs - 2 * 86_400_000 },
		],
		{ nowMs, isTrusted: (dir) => dir !== pUntrusted },
	);
	expect(selected).toEqual([p1, p2]);
});

it("isolates per-project failures so remaining projects still run", async () => {
	const root = realpathSync(makeTempDir());
	const [p1, p2] = [join(root, "p1"), join(root, "p2")];
	mkdirSync(p1, { recursive: true });
	mkdirSync(p2, { recursive: true });
	const ran: string[] = [];
	const errors: unknown[] = [];
	const scheduler = new SleepHygieneIdleScheduler({
		agentDir: root,
		isIdle: () => true,
		listProjectCwds: () => [p1, p2],
		loadSleepHygiene: async () => ({
			runSleepHygiene: async (opts) => {
				const label = opts.location.projectPath ?? "global";
				if (label === p1) throw new Error("Simulated EACCES on p1");
				ran.push(label);
				return {};
			},
		}),
		onError: (err) => errors.push(err),
	});
	expect(await scheduler.runIfDue()).toBe(true);
	expect(ran).toEqual(["global", p2]);
	expect(errors).toHaveLength(1);
});
