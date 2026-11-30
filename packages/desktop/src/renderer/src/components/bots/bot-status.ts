import {
	type BotIssue,
	type BotRunRecord,
	type BotSummary,
	isSubagentRunAttention,
	type SubagentPanelRun,
} from "@drone/shared";
import type { MessageKey } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import type { BotRing } from "./BotAvatar";

/** 名册里一行可能同时有几种状态；每种都有文字，不只靠颜色。 */
export type BotStatus =
	| { kind: "invalid" | "conflict"; issues: BotIssue[] }
	| { kind: "mainConflict" | "draft" | "unapproved" | "working" | "lastFailed" | "main" | "ready" }
	| { kind: "waiting"; count: number };

/** 「上一次没做成」：最近一次工作出错或因 Drone 意外退出而中断（用户主动停下的不算）。 */
export function lastRunFailed(run: BotRunRecord | null | undefined): boolean {
	return run?.status === "error" || run?.status === "interrupted";
}

/** 一次面板工作是否在等用户：等回复 / 等审批，或它的子会话里有待答的问询。 */
function runNeedsUser(run: SubagentPanelRun, askCounts: Record<string, number>): boolean {
	if (run.status === "done" || run.status === "error" || run.status === "aborted") return false;
	return (
		isSubagentRunAttention(run.status) || (!!run.childSessionId && (askCounts[run.childSessionId] ?? 0) > 0)
	);
}

/** 所有会话里正在等用户的 bot 工作（导航入口的数字；每次工作只算一次）。 */
export function countRunsNeedingUser(
	runsBySession: Record<string, Record<string, SubagentPanelRun>>,
	askCounts: Record<string, number>,
	match?: (run: SubagentPanelRun) => boolean,
): number {
	let count = 0;
	for (const runs of Object.values(runsBySession))
		for (const run of Object.values(runs))
			if ((!match || match(run)) && runNeedsUser(run, askCounts)) count++;
	return count;
}

/** 面板工作记录里的智能体名 + 来源 对得上这个 bot。 */
export function runBelongsTo(run: SubagentPanelRun, bot: BotSummary): boolean {
	return run.agent === bot.name && run.source === bot.source;
}

export function botStatuses(
	row: BotRow,
	waiting: number,
	lastRun: BotRunRecord | null | undefined,
): BotStatus[] {
	const { bot } = row;
	const out: BotStatus[] = [];
	if (row.mainConflict) out.push({ kind: "mainConflict" });
	if (bot.state === "invalid") out.push({ kind: "invalid", issues: bot.issues });
	if (bot.state === "conflict") out.push({ kind: "conflict", issues: bot.issues });
	if (bot.state === "draft") out.push({ kind: "draft" });
	if (bot.state === "unapproved") out.push({ kind: "unapproved" });
	if (waiting > 0) out.push({ kind: "waiting", count: waiting });
	if (bot.working) out.push({ kind: "working" });
	if (!bot.working && lastRunFailed(lastRun)) out.push({ kind: "lastFailed" });
	if (out.length === 0) out.push({ kind: bot.main ? "main" : "ready" });
	return out;
}

/** 外圈只表示三种：在等你（琥珀）优先，其次正在工作（蓝），再次上一次没做成（红）。 */
export function botRing(statuses: readonly BotStatus[]): BotRing {
	if (statuses.some((status) => status.kind === "waiting")) return "waiting";
	if (statuses.some((status) => status.kind === "working")) return "working";
	if (statuses.some((status) => status.kind === "lastFailed")) return "failed";
	return "none";
}

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** 定义问题码 → 人话（参数里的 field 用于 field-type）。 */
export function issueText(t: Translate, issue: BotIssue): string {
	const field = issue.params?.field;
	return t(`bots.issue.${issue.code}`, { field: field === undefined ? "" : String(field) });
}

export function statusText(t: Translate, status: BotStatus): string {
	switch (status.kind) {
		case "invalid":
		case "conflict": {
			const reasons = status.issues
				.filter((issue) => issue.code !== "needs-approval")
				.map((issue) => issueText(t, issue))
				.join("；");
			return t(`bots.status.${status.kind}`, { reasons });
		}
		case "waiting":
			return t("bots.status.waiting", { count: status.count });
		default:
			return t(`bots.status.${status.kind}`);
	}
}
