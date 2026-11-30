import type {
	HandoffChanged,
	HandoffEvidence,
	HandoffRecord,
	HandoffReport,
	HandoffVerdict,
	PiApi,
} from "@drone/shared";
import { vi } from "vitest";

const T0 = Date.UTC(2026, 10, 30, 1, 12);

export const BRIEF = {
	goal: "补入第二批样本后，干旱处理相对正常灌溉有哪些基因差异表达",
	scope: "只用已登记的第 3 版计数矩阵，不重新比对",
	acceptance: "结果表各列齐全，写明谁比谁",
	verification: "分析前检查全部通过，依据清单能逐项对上",
	deliverables: "结果表、依据清单、与原定分析方案不一致的地方",
};

export const fileEvidence = (label: string, row: number): HandoffEvidence => ({
	kind: "file",
	label,
	path: "meta/samples.tsv",
	row,
});

export const outputEvidence = (truncated = false): HandoffEvidence => ({
	kind: "output",
	label: "列名核对",
	command: "head -1 counts.tsv",
	excerpt: "gene\tS1\tS2\tS3",
	truncated,
	sha256: "a".repeat(64),
});

export function report(verdict: HandoffVerdict, overrides: Partial<HandoffReport> = {}): HandoffReport {
	return {
		verdict,
		author: "bot",
		summary: `${verdict} 的摘要`,
		evidence: [fileEvidence("样本信息表 第 7 行", 7)],
		findings: [],
		questions: [],
		droppedFindings: 0,
		dropped: [],
		submissions: 1,
		submittedAt: T0 + 60_000,
		...overrides,
	};
}

/** 一份交接（默认给分析 bot、由主 bot 交办、还没回报）。 */
export function handoff(runId: string, overrides: Partial<HandoffRecord> = {}): HandoffRecord {
	const base: HandoffRecord = {
		v: 1,
		handoffId: runId,
		runId,
		taskId: null,
		fromBotId: "main",
		toBotId: "analysis",
		toBotName: "分析",
		projectDir: "/work/rice-drought",
		task: "差异表达",
		brief: BRIEF,
		createdAt: T0,
		updatedAt: T0,
		reminded: false,
		history: [],
		verdictChanged: false,
		everFlagged: false,
		gateRefs: [],
	};
	const record = { ...base, ...overrides };
	if (record.report && overrides.history === undefined)
		record.history = [
			{
				verdict: record.report.verdict,
				author: record.report.author,
				...(record.report.hostReason ? { hostReason: record.report.hostReason } : {}),
				summary: record.report.summary,
				evidenceCount: record.report.evidence.length,
				droppedFindings: record.report.droppedFindings,
				submittedAt: record.report.submittedAt,
			},
		];
	return record;
}

/** 卡住了、带两个问题（早晨场景里分析 bot 的那次工作）。 */
export function blockedWithQuestions(runId = "h-blocked"): HandoffRecord {
	return handoff(runId, {
		report: report("blocked", {
			summary: "样本信息表里有 2 个样本的名字，在计数矩阵里找不到对应的列。",
			evidence: [fileEvidence("样本信息表 第 7 行", 7), fileEvidence("样本信息表 第 9 行", 9)],
			questions: [
				{
					id: "q1",
					question: "这 2 个样本，是把名字改成一致后纳入，还是这次先不纳入？",
					reason: "名字对不上",
				},
				{ id: "q2", question: "改名时以样本信息表为准还是以计数矩阵为准？", reason: "" },
			],
		}),
	});
}

/** 模拟的 window.pi 交接方法；`emit` 推一条变化事件。 */
export function handoffBridge(records: HandoffRecord[]) {
	const listeners = new Set<(event: HandoffChanged) => void>();
	const state = { records: [...records] };
	return {
		handoffState: state,
		getHandoff: vi.fn<PiApi["getHandoff"]>(
			async (runId) => state.records.find((record) => record.runId === runId) ?? null,
		),
		listHandoffs: vi.fn<PiApi["listHandoffs"]>(async (query) => {
			const all = state.records.filter((record) => "botId" in query && record.toBotId === query.botId);
			return { handoffs: all, total: all.length, offset: 0 };
		}),
		// T671：「已处理」由宿主写进记录（记下被标记那份回报的提交时间）并推一条变化。
		markHandoffHandled: vi.fn<PiApi["markHandoffHandled"]>(async (runId) => {
			const record = state.records.find((item) => item.runId === runId);
			if (!record?.report) throw new Error(`handoff-no-report: ${runId}`);
			const next = { ...record, handled: { at: Date.now(), submittedAt: record.report.submittedAt } };
			state.records = state.records.map((item) => (item.runId === runId ? next : item));
			for (const listener of listeners) listener({ handoff: next });
			return next;
		}),
		onHandoffChanged: vi.fn<PiApi["onHandoffChanged"]>((cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		}),
		emit(record: HandoffRecord) {
			state.records = [...state.records.filter((item) => item.runId !== record.runId), record];
			for (const listener of listeners) listener({ handoff: record });
		},
	};
}
