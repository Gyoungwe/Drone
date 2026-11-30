import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import type { BotRunRecord, DeliveryGateReason, HandoffRecord } from "@drone/shared";
import { type AnalysisResult, analysisResultOf } from "./analysis-result";
import { within } from "./evidence";
import type { HandoffGateMark } from "./recorder";
import { sha256File } from "./review-scope";
import { REVIEW_BOT_ID } from "./work-extras";

/** 闸门要读的交接：按编号取一份（附签名核对结果）、复核工作在运行索引里的状态、标记被闸门引用、签名是否可用。 */
export interface DeliveryGatePort {
	get(runId: string): Promise<HandoffRecord | null>;
	/** 运行索引里这些编号的运行（查不到的不在结果里）。 */
	runs(runIds: readonly string[]): Promise<BotRunRecord[]>;
	markGateReference(mark: HandoffGateMark): Promise<HandoffRecord>;
	signingAvailable(): Promise<boolean>;
}

type Verdict = { pass: HandoffRecord } | { reason: DeliveryGateReason };

/**
 * 一次复核：交接记录与它在运行索引里的运行（被淘汰了就没有）。记录找不到（被删）、读不出来或签名无效时
 * 为 null：内容不可信，闸门当它提到了这次分析的每份文件，排在最后时整份拒绝（review-unverifiable）。
 */
interface ReviewWork {
	record: HandoffRecord | null;
	run: BotRunRecord | undefined;
}

/** 签名有效、接收方是随包自带的审核 bot：只有这样的交接才算一次复核。 */
function isBuiltinReview(record: HandoffRecord): boolean {
	return (
		record.signatureValid === true && record.toBotId === REVIEW_BOT_ID && record.toBotSource === "builtin"
	);
}

/**
 * 这次复核工作是否已结束。运行索引没有签名，只用来回答这一个问题，不用来排先后：改它最多让判定更严，
 * 或让一次本来就交了「通过」的复核提前被采纳。运行索引里查不到时算没结束；例外是因被闸门引用而保留、
 * 运行记录已被淘汰的复核（gateRefs 在签过名的记录里，闸门只引用已结束的复核）。
 */
function hasEnded(record: HandoffRecord, run: BotRunRecord | undefined): boolean {
	return run ? run.status !== "running" : record.gateRefs.length > 0;
}

/** 最近一次已结束的复核对这份文件（当前内容哈希）的判定。 */
function judge(
	record: HandoffRecord,
	run: BotRunRecord | undefined,
	sha256: string,
	expected: string,
): Verdict {
	const report = record.report;
	if (report?.author !== "bot") return { reason: "review-host-recorded" };
	if (report.verdict === "issue") return { reason: "review-issue" };
	if (report.verdict === "blocked") return { reason: "review-blocked" };
	// 交了「通过」但工作出错、被中止或中断：这次复核没有完成，不算结论。
	if (run && run.status !== "done") return { reason: "review-blocked" };
	return expected === sha256 ? { pass: record } : { reason: "changed-after-review" };
}

export interface GatedFile {
	path: string;
	verdict: Verdict;
	analysis?: HandoffRecord;
}

interface Covering {
	review: ReviewWork;
	/** 派活时宿主记下的这份文件的摘要。 */
	expected: string;
}

/**
 * 提到这份文件的复核（按分析交接里签过名的 reviewRuns 派发顺序）里，只看派得最晚的那一次，不往前找：
 * 记录找不到、读不出或签名无效是 review-unverifiable（失败即拒绝）；还没结束或运行索引里查不到是 review-pending；
 * 否则要签名有效、是随包审核 bot、bot 交的「通过」、工作正常完成、摘要与当前文件一致才通过。
 * 签名有效但不是审核 bot 的记录不参与，只有它们时是 not-review-bot。
 */
function judgeCovering(covering: readonly Covering[], sha256: string): Verdict {
	const counted = covering.filter(({ review }) => !review.record || isBuiltinReview(review.record));
	const latest = counted[counted.length - 1];
	if (!latest) return { reason: "not-review-bot" };
	const { record, run } = latest.review;
	if (!record) return { reason: "review-unverifiable" };
	if (!hasEnded(record, run)) return { reason: "review-pending" };
	return judge(record, run, sha256, latest.expected);
}

/** 一份分析结果：按复核过它的交接判定（见 judgeCovering）；没有复核提到它时区分「不在范围」与「没复核」。 */
export async function judgeFile(
	realFile: string,
	analysis: HandoffRecord,
	reviews: readonly ReviewWork[],
): Promise<GatedFile> {
	const { sha256 } = await sha256File(realFile);
	const covering = reviews.flatMap((review) =>
		// 不可信的记录（找不到、读不出、签名无效）没有可信的文件清单：当作它提到了这次分析的每份文件。
		!review.record
			? [{ review, expected: "" }]
			: (review.record.reviewFiles ?? [])
					.filter((file) => file.path === realFile)
					.map((file) => ({ review, expected: file.sha256 })),
	);
	if (covering.length) return { path: realFile, verdict: judgeCovering(covering, sha256), analysis };
	// 没有任何复核提到它：同一个结果目录里别的文件被复核过，就是「不在复核范围里」。
	const resultDir = analysis.resultDir ?? "";
	const sibling = reviews.some(
		({ record }) =>
			!!record &&
			isBuiltinReview(record) &&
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
	"review-unverifiable":
		"the review record cannot be verified (it may have been changed outside Drone), so it does not count",
	"analysis-unverifiable":
		"the record of the analysis work that produced this file cannot be verified (it may have been changed outside Drone)",
	"analysis-unrecorded":
		"this file is in an analysis results folder, but Drone has no record of the analysis work for that folder (the record may have been deleted, or the folder was moved or not made by Drone)",
	"signing-unavailable":
		"this computer has no usable system keychain, so Drone cannot verify the review of analysis results",
};

const NEXT_STEP = {
	review:
		'Next step: hand these files to the review bot for review (subagent with agent "review", a full brief, and review_files listing them). Deliver again after it reports pass; if a file changed after review or its review record cannot be verified, have it reviewed again.',
	analysis:
		"For a file whose analysis record cannot be verified or is missing, a new review cannot fix that record: have the analysis bot produce the result again (it gets a new results folder), then have the new result reviewed.",
	keychain:
		"Analysis results cannot be delivered on this computer until a system keychain is available; the user can still open the files from their folder.",
};

/** 重新复核解决不了的原因（下一步不是「交给审核 bot」）。 */
const NOT_FIXED_BY_REVIEW: ReadonlySet<DeliveryGateReason> = new Set([
	"signing-unavailable",
	"analysis-unverifiable",
	"analysis-unrecorded",
]);

/** 拒绝说明：哪几份没过、各自原因、下一步。 */
export function refusalText(failed: ReadonlyArray<{ display: string; reason: DeliveryGateReason }>): string {
	const reasons = new Set(failed.map((item) => item.reason));
	const reproduce = reasons.has("analysis-unverifiable") || reasons.has("analysis-unrecorded");
	const review = [...reasons].some((reason) => !NOT_FIXED_BY_REVIEW.has(reason));
	return [
		"deliver_files refused: analysis results can only be delivered after Drone's review bot has reviewed them and reported pass. Nothing was delivered.",
		...failed.map((item) => `- ${item.display}: ${REASON_TEXT[item.reason]}`),
		...(review ? [NEXT_STEP.review] : []),
		...(reproduce ? [NEXT_STEP.analysis] : []),
		...(reasons.has("signing-unavailable") ? [NEXT_STEP.keychain] : []),
	].join("\n");
}

/**
 * 交付闸门：同一次调用里任何一份分析结果没过就整次拒绝（不做部分交付）。只认签名有效的交接记录，
 * 每份文件只看最近派出的那一次复核（T670）。
 * 这是流程闸门：管的是结果目录里的文件，不管被挪走或复制出去（不再在 `analysis-results/<编号>` 形状目录里）
 * 的副本；结果目录里的文件找不到有效记录（被删、被改、被换）一律拒绝。签名挡得住在 Drone 之外改记录，
 * 挡不住先解出宿主密钥再重签的进程，也挡不住重启后把同一份记录较早的版本换回来。
 */
export class DeliveryGate {
	constructor(private readonly port: DeliveryGatePort) {}

	/** 复核过这次分析结果的交接及其运行（分析交接上按派发顺序记着编号；找不到或不可信的记录也留着位置）。 */
	private async reviewsOf(analysis: HandoffRecord): Promise<ReviewWork[]> {
		const ids = analysis.reviewRuns ?? [];
		const runOf = new Map((await this.port.runs(ids)).map((run) => [run.runId, run]));
		return Promise.all(
			ids.map(async (id) => {
				const record = await this.port.get(id);
				return { record: record?.signatureValid === true ? record : null, run: runOf.get(id) };
			}),
		);
	}

	/** 签名不可用时一律拒绝（不退化成不核对）；分析记录核对不过或找不到时同样拒绝。 */
	private async judgeAnalysis(realFile: string, match: AnalysisResult, signing: boolean): Promise<GatedFile> {
		if (!signing) return { path: realFile, verdict: { reason: "signing-unavailable" } };
		if ("refused" in match) return { path: realFile, verdict: { reason: match.refused } };
		return judgeFile(realFile, match.record, await this.reviewsOf(match.record));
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
		const gated: Array<{ path: string; match: AnalysisResult }> = [];
		for (const path of paths) {
			const match = await analysisResultOf(path, this.port);
			if (match) gated.push({ path, match });
		}
		const outcome = new Map<string, { independent: boolean }>();
		if (!gated.length) return outcome;
		const signing = await this.port.signingAvailable();
		const judged = await Promise.all(
			gated.map(async ({ path, match }) => ({
				...(await this.judgeAnalysis(await realpath(path), match, signing)),
				path,
			})),
		);
		const failed = judged.flatMap(({ path, verdict }) =>
			"reason" in verdict ? [{ display: displayPath(cwd, path), reason: verdict.reason }] : [],
		);
		if (failed.length) throw new Error(refusalText(failed));
		for (const { path, verdict, analysis } of judged) {
			if (!("pass" in verdict) || !analysis) continue;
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
