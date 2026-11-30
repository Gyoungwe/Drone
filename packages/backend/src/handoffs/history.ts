import { HANDOFF_HISTORY_MAX, type HandoffRecord, type HandoffReport } from "@drone/shared";

/** 历史满了时拒绝再交（工具把它当错误交给模型；当前回报不变）。 */
export const HISTORY_FULL = "handoff-report-limit";

/**
 * 记下一份新的当前回报，并把它只追加进提交历史（bot 合格提交与宿主代记都进）；
 * 同时更新「结论改过」「出现过有疑点或卡住了」两个标记。历史满了抛错，不改记录。
 */
export function appendReport(record: HandoffRecord, report: HandoffReport): HandoffRecord {
	if (record.history.length >= HANDOFF_HISTORY_MAX)
		throw new Error(
			`${HISTORY_FULL}: this handoff already has ${HANDOFF_HISTORY_MAX} recorded reports; the last accepted one stands. Do not submit again.`,
		);
	const history = [
		...record.history,
		{
			verdict: report.verdict,
			author: report.author,
			...(report.hostReason ? { hostReason: report.hostReason } : {}),
			summary: report.summary,
			evidenceCount:
				report.evidence.length + report.findings.reduce((sum, finding) => sum + finding.evidence.length, 0),
			droppedFindings: report.droppedFindings,
			submittedAt: report.submittedAt,
		},
	];
	return {
		...record,
		report,
		history,
		verdictChanged: new Set(history.map((entry) => entry.verdict)).size > 1,
		everFlagged: history.some((entry) => entry.verdict !== "pass"),
	};
}
