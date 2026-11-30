import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import type { DeliveryGateReason, HandoffRecord } from "@drone/shared";
import { analysisResultOf } from "./analysis-result";
import { within } from "./evidence";
import type { HandoffGateMark } from "./recorder";
import { sha256File } from "./review-scope";
import { REVIEW_BOT_ID } from "./work-extras";

/** 闸门要读的交接：按编号取一份、标记被闸门引用。 */
export interface DeliveryGatePort {
	get(runId: string): Promise<HandoffRecord | null>;
	markGateReference(mark: HandoffGateMark): Promise<HandoffRecord>;
}

type Verdict = { pass: HandoffRecord } | { reason: DeliveryGateReason };

/** 一份复核交接对这份文件（当前内容哈希）的判定。 */
function judge(record: HandoffRecord, sha256: string, expected: string): Verdict {
	if (record.toBotId !== REVIEW_BOT_ID || record.toBotSource !== "builtin")
		return { reason: "not-review-bot" };
	const report = record.report;
	if (!report) return { reason: "review-pending" };
	if (report.author !== "bot") return { reason: "review-host-recorded" };
	if (report.verdict === "issue") return { reason: "review-issue" };
	if (report.verdict === "blocked") return { reason: "review-blocked" };
	return expected === sha256 ? { pass: record } : { reason: "changed-after-review" };
}

/** 多份记录都没过时，挑最能说明问题的一条原因。 */
const PRIORITY: readonly DeliveryGateReason[] = [
	"changed-after-review",
	"review-issue",
	"review-blocked",
	"review-host-recorded",
	"review-pending",
	"not-review-bot",
];

export interface GatedFile {
	path: string;
	verdict: Verdict;
	analysis: HandoffRecord;
}

/** 一份分析结果：找复核过它的交接，任何一份满足全部条件就通过。 */
export async function judgeFile(
	realFile: string,
	analysis: HandoffRecord,
	reviews: readonly HandoffRecord[],
): Promise<GatedFile> {
	const { sha256 } = await sha256File(realFile);
	const verdicts = reviews.flatMap((record) =>
		(record.reviewFiles ?? [])
			.filter((file) => file.path === realFile)
			.map((file) => judge(record, sha256, file.sha256)),
	);
	const pass = verdicts.find((verdict) => "pass" in verdict);
	if (pass) return { path: realFile, verdict: pass, analysis };
	const reasons = new Set(verdicts.flatMap((verdict) => ("reason" in verdict ? [verdict.reason] : [])));
	const reason = PRIORITY.find((item) => reasons.has(item));
	if (reason) return { path: realFile, verdict: { reason }, analysis };
	// 没有任何复核提到它：同一个结果目录里别的文件被复核过，就是「不在复核范围里」。
	const resultDir = analysis.resultDir ?? "";
	const sibling = reviews.some(
		(record) =>
			record.toBotId === REVIEW_BOT_ID &&
			record.toBotSource === "builtin" &&
			(record.reviewFiles ?? []).some((file) => within(resultDir, file.path)),
	);
	return { path: realFile, verdict: { reason: sibling ? "not-in-scope" : "no-review" }, analysis };
}

/** 给模型和用户看的原因（不带内部编号）。 */
const REASON_TEXT: Record<DeliveryGateReason, string> = {
	"no-review": "no review record: the review bot has not reviewed this file",
	"not-in-scope":
		"no review record: the review bot reviewed other files from this analysis, but not this one",
	"not-review-bot":
		"no review record: the only review on file came from a bot that is not Drone's built-in review bot",
	"review-pending": "no review record yet: the review of this file has not finished",
	"review-issue": "the review found issues with this file",
	"review-blocked": "the review of this file got stuck and reached no conclusion",
	"review-host-recorded": "the review of this file got stuck: the review bot never reported a conclusion",
	"changed-after-review": "the file was changed after it was reviewed",
};

/** 拒绝说明：哪几份没过、各自原因、下一步。 */
export function refusalText(failed: ReadonlyArray<{ display: string; reason: DeliveryGateReason }>): string {
	return [
		"deliver_files refused: analysis results can only be delivered after Drone's review bot has reviewed them and reported pass. Nothing was delivered.",
		...failed.map((item) => `- ${item.display}: ${REASON_TEXT[item.reason]}`),
		'Next step: hand these files to the review bot for review (subagent with agent "review", a full brief, and review_files listing them). Deliver again after it reports pass; if a file changed after review, have it reviewed again.',
	].join("\n");
}

/** 交付闸门：同一次调用里任何一份分析结果没过就整次拒绝（不做部分交付）。 */
export class DeliveryGate {
	constructor(private readonly port: DeliveryGatePort) {}

	/** 复核过这次分析结果的交接（分析交接上记着编号；已删掉的找不到就不算）。 */
	private async reviewsOf(analysis: HandoffRecord): Promise<HandoffRecord[]> {
		const records = await Promise.all((analysis.reviewRuns ?? []).map((id) => this.port.get(id)));
		return records.filter((record): record is HandoffRecord => !!record);
	}

	/**
	 * 判定并在全部通过时标记被引用的复核交接；有没过的就抛出拒绝说明（整次拒绝）。
	 * 返回每份通过的分析结果是否独立复核（键是传进来的路径；不是分析结果的不在里面）。
	 */
	async check(
		paths: readonly string[],
		ref: string,
		cwd: string,
	): Promise<Map<string, { independent: boolean }>> {
		const gated: Array<{ path: string; analysis: HandoffRecord }> = [];
		for (const path of paths) {
			const analysis = await analysisResultOf(path, this.port);
			if (analysis) gated.push({ path, analysis });
		}
		const outcome = new Map<string, { independent: boolean }>();
		if (!gated.length) return outcome;
		const judged = await Promise.all(
			gated.map(async ({ path, analysis }) => ({
				...(await judgeFile(await realpath(path), analysis, await this.reviewsOf(analysis))),
				path,
			})),
		);
		const failed = judged.flatMap(({ path, verdict }) =>
			"reason" in verdict ? [{ display: displayPath(cwd, path), reason: verdict.reason }] : [],
		);
		if (failed.length) throw new Error(refusalText(failed));
		for (const { path, verdict, analysis } of judged) {
			if (!("pass" in verdict)) continue;
			// 用到的复核交接与登记结果目录的分析交接都标记为被闸门引用（永久保留）。
			await this.port.markGateReference({ runId: verdict.pass.handoffId, ref });
			await this.port.markGateReference({ runId: analysis.handoffId, ref });
			outcome.set(path, { independent: verdict.pass.independence?.independent === true });
		}
		return outcome;
	}
}

function displayPath(cwd: string, path: string): string {
	const rel = relative(cwd, path);
	return rel && within(cwd, path) ? rel : path;
}
