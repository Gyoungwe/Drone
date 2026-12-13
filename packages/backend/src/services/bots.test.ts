import { HandoffRecordSchema } from "@drone/shared";
import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import type { PiBotsHandoffRecord, PiBotsRunRecord } from "../extensions/pi-bots-store";
import { mapHandoffRecord, mapRunRecord } from "./bots-mappers";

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
		state: overrides.state ?? "finished",
		revision: overrides.revision ?? 1,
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

function makePiBotsHandoff(
	overrides: Partial<Extract<PiBotsHandoffRecord, { v: 1 }>> = {},
): PiBotsHandoffRecord {
	return {
		v: 1,
		id: "h-real-1",
		runId: "run-real-1",
		rootRunId: "run-real-1",
		botId: "review",
		isReview: true,
		bundledReview: true,
		verdict: "pass",
		summary: "已复核全部 4 份核心结果文件，统计口径一致。",
		evidence: [
			{ path: "results/deg.csv", note: "N".repeat(220), lineStart: 12 },
			{ path: "results/volcano.png", quote: "Q".repeat(180) },
			{ path: "results/summary.md" },
			{ path: "results/qc.tsv", note: "样本量核对通过" },
			{ path: "   ", note: "空路径应被忽略" },
		],
		findings: [
			{ message: "无有效路径的 finding 应降级进 dropped", evidence: [{ path: "" }] },
			{
				message: "M".repeat(2200),
				evidence: [{ path: "results/deg.csv", note: "超长说明".repeat(60) }],
			},
		],
		droppedWithoutEvidence: 1,
		candidates: [],
		reviewedFiles: [
			{ path: "results/deg.csv", sha256: "a".repeat(64) },
			{ path: "results/bad.csv", sha256: "not-a-sha" },
		],
		signed: true,
		signature: "b".repeat(64),
		createdAt: "2026-12-09T12:00:00.000Z",
		...overrides,
	};
}

describe("mapHandoffRecord", () => {
	it("produces a HandoffRecordSchema-valid record without leaking signature over IPC", () => {
		const mapped = mapHandoffRecord(makePiBotsHandoff());
		expect(Check(HandoffRecordSchema, mapped)).toBe(true);
		expect(mapped.signature).toBeUndefined();
		expect(mapped.signatureValid).toBe(true);
		expect(mapped.brief.goal).toBe("已复核全部 4 份核心结果文件，统计口径一致。");
		expect(mapped.brief.scope).toBe("");
		expect(mapped.report?.evidence).toHaveLength(4);
		expect(mapped.report?.evidence[0]?.label.length).toBeLessThanOrEqual(160);
		expect(mapped.report?.findings).toHaveLength(1);
		expect(mapped.report?.findings[0]?.summary.length).toBe(2000);
		expect(mapped.report?.dropped).toHaveLength(1);
		expect(mapped.report?.droppedFindings).toBe(2);
		expect(mapped.reviewFiles).toHaveLength(1);
	});

	it("backfills task, brief sections, and session metadata from associated PiBotsRunRecord", () => {
		const run = makeRun({
			runId: "run-real-1",
			from: "main",
			to: "review",
			task: "核对全部差异表达与图表一致性",
			brief: {
				goal: "独立复核主图和统计表",
				scope: "results/ 目录",
				acceptance: "无数据泄露",
				verify: "对比原始矩阵哈希",
				report: "给出 pass/issue 结论",
			},
		});
		const mapped = mapHandoffRecord(makePiBotsHandoff({ findings: [] }), run);
		expect(Check(HandoffRecordSchema, mapped)).toBe(true);
		expect(mapped.fromBotId).toBe("main");
		expect(mapped.parentSessionId).toBe("sess-parent");
		expect(mapped.childSessionId).toBe("sess-child");
		expect(mapped.projectDir).toBe("/work/project");
		expect(mapped.task).toBe("核对全部差异表达与图表一致性");
		expect(mapped.brief).toEqual({
			goal: "独立复核主图和统计表",
			scope: "results/ 目录",
			acceptance: "无数据泄露",
			verification: "对比原始矩阵哈希",
			deliverables: "给出 pass/issue 结论",
		});
	});
});
