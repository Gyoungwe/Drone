import { describe, expect, it } from "vitest";
import type { PiBotsRunRecord } from "../extensions/pi-bots-store";
import { mapRunRecord } from "./bots-mappers";

function makeRun(overrides: Partial<PiBotsRunRecord> = {}): PiBotsRunRecord {
	return {
		v: 1,
		runId: "run-1",
		rootRunId: "run-1",
		sessionId: "sess-child",
		parentSessionId: "sess-parent",
		from: "main",
		to: "analysis",
		depth: 1,
		round: 1,
		status: "completed",
		cwd: "/work/project",
		task: "完成差异表达分析\n补充火山图与富集表",
		summary: "已产出 312 个显著差异基因与图 2A。",
		tokenUsage: 1200,
		startedAt: "2026-12-06T10:00:00.000Z",
		finishedAt: "2026-12-06T10:05:00.000Z",
		...overrides,
	};
}

describe("mapRunRecord", () => {
	it("maps brief.goal first, falls back to first line of task, and preserves summary", () => {
		const fromBrief = mapRunRecord(
			makeRun({
				brief: {
					goal: "检查质控表并核对批次效应\n第二行细节",
					scope: "qc/",
					acceptance: "",
					verify: "",
					report: "",
				},
			}),
		);
		expect(fromBrief.task).toBe("检查质控表并核对批次效应");
		expect(fromBrief.summary).toBe("已产出 312 个显著差异基因与图 2A。");
		expect(fromBrief.status).toBe("done");

		const fromTask = mapRunRecord(makeRun());
		expect(fromTask.task).toBe("完成差异表达分析");
		expect(fromTask.childSessionId).toBe("sess-child");
		expect(fromTask.parentSessionId).toBe("sess-parent");
	});

	it("truncates long task titles to 240 chars and summaries to 300 chars", () => {
		const mapped = mapRunRecord(
			makeRun({
				task: "A".repeat(320),
				summary: "B".repeat(420),
			}),
		);
		expect(mapped.task?.length).toBe(240);
		expect(mapped.summary?.length).toBe(300);
	});

	it("omits task and summary when blank", () => {
		const mapped = mapRunRecord(makeRun({ task: "   ", summary: "  ", status: "failed" }));
		expect(mapped.status).toBe("error");
		expect(mapped.task).toBeUndefined();
		expect(mapped.summary).toBeUndefined();
	});
});
