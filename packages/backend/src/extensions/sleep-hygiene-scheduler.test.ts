import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DroneEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { listMemoryActivity } from "../services/memory-activity-log";
import { listMemoryConflicts } from "../services/memory-conflicts-store";
import { MemorySyncBus } from "../services/memory-sync-bus";
import {
	MAX_SLEEP_HYGIENE_PROJECTS,
	persistSleepHygieneReport,
	SleepHygieneIdleScheduler,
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

describe("SleepHygieneIdleScheduler", () => {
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
});
