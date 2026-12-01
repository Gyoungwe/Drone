import {
	HANDOFF_CANDIDATE_BODY_MAX,
	HANDOFF_CANDIDATE_KINDS,
	HANDOFF_CANDIDATES_MAX,
	HANDOFF_ZOTERO_LIMITS,
	type HandoffDroppedFinding,
	type HandoffVerdict,
} from "@drone/shared";
import { Type } from "typebox";
import type { BotRunDeps } from "../bots/run-tracker";
import type { AgentToolResult, ToolDefinition } from "../session-engine/sdk";
import type { EvaluatedReport } from "./evidence";
import { retrievalOutcome, verifiedVerdict } from "./retrieval-outcome";

export const HANDOFF_REPORT_TOOL = "handoff_report";

const evidenceItem = Type.Object({
	kind: Type.Union(
		[
			Type.Literal("file"),
			Type.Literal("contract"),
			Type.Literal("check"),
			Type.Literal("receipt"),
			Type.Literal("output"),
		],
		{
			description:
				"file: path (+line/column or sheet/row); contract: ref_kind + ref_id; check: tool + item + outcome; receipt: id; output: command + excerpt",
		},
	),
	label: Type.Optional(
		Type.String({ maxLength: 160, description: 'Short human phrase, e.g. "sample sheet, row 7"' }),
	),
	path: Type.Optional(Type.String({ description: "file: absolute or relative to the working directory" })),
	line: Type.Optional(Type.Integer({ minimum: 1 })),
	column: Type.Optional(Type.Integer({ minimum: 1 })),
	sheet: Type.Optional(Type.String({ maxLength: 120 })),
	row: Type.Optional(Type.Integer({ minimum: 1 })),
	ref_kind: Type.Optional(Type.String({ description: "contract: object kind, e.g. evidence-manifest" })),
	ref_id: Type.Optional(Type.String({ description: "contract: object id" })),
	revision: Type.Optional(Type.Integer({ minimum: 0 })),
	content_hash: Type.Optional(Type.String()),
	tool: Type.Optional(Type.String({ description: "check: which checker" })),
	item: Type.Optional(Type.String({ description: "check: which item" })),
	outcome: Type.Optional(Type.String({ description: "check: the result" })),
	id: Type.Optional(Type.String({ description: "receipt: reading receipt id" })),
	command: Type.Optional(Type.String({ maxLength: 1000, description: "output: the command that ran" })),
	excerpt: Type.Optional(
		Type.String({ maxLength: 20_000, description: "output: the relevant lines (kept up to 1000 chars)" }),
	),
});

const zoteroText = (maxLength: number, description?: string) =>
	Type.String({ maxLength, ...(description ? { description } : {}) });

/** zotero-item 的结构化字段（T678）：用户采纳时 Drone 只把这些字段发给 Zotero。 */
const zoteroItem = Type.Object(
	{
		title: zoteroText(HANDOFF_ZOTERO_LIMITS.title),
		doi: zoteroText(HANDOFF_ZOTERO_LIMITS.doi, "Exact DOI, e.g. 10.1038/s41586-020-2649-2"),
		item_type: Type.Optional(
			zoteroText(40, "journalArticle (default), conferencePaper, preprint, book, ..."),
		),
		creators: Type.Optional(
			Type.Array(
				Type.Object({
					last_name: Type.Optional(zoteroText(HANDOFF_ZOTERO_LIMITS.name)),
					first_name: Type.Optional(zoteroText(HANDOFF_ZOTERO_LIMITS.name)),
					name: Type.Optional(zoteroText(HANDOFF_ZOTERO_LIMITS.name, "An organisation")),
				}),
				{ maxItems: HANDOFF_ZOTERO_LIMITS.creators, description: "Authors in order" },
			),
		),
		date: Type.Optional(zoteroText(10, "Year, or YYYY-MM / YYYY-MM-DD")),
		url: Type.Optional(zoteroText(HANDOFF_ZOTERO_LIMITS.url, "http(s) link to the item")),
		tags: Type.Optional(
			Type.Array(zoteroText(HANDOFF_ZOTERO_LIMITS.tag), { maxItems: HANDOFF_ZOTERO_LIMITS.tags }),
		),
	},
	{
		description:
			"zotero-item only, required: the item's fields. When the user adopts it, Drone sends exactly these fields to Zotero; the body is never sent.",
	},
);

export const handoffReportParams = Type.Object({
	verdict: Type.Union([Type.Literal("pass"), Type.Literal("issue"), Type.Literal("blocked")], {
		description: "pass = done as briefed; issue = found a problem; blocked = cannot continue",
	}),
	summary: Type.String({ minLength: 1, maxLength: 4000, description: "Short conclusion for the dispatcher" }),
	evidence: Type.Optional(
		Type.Array(evidenceItem, { maxItems: 30, description: "Evidence for the conclusion itself" }),
	),
	findings: Type.Optional(
		Type.Array(
			Type.Object({
				summary: Type.String({ maxLength: 2000 }),
				evidence: Type.Optional(Type.Array(evidenceItem, { maxItems: 10 })),
			}),
			{ maxItems: 30, description: "Specific findings; each needs its own evidence or it is discarded" },
		),
	),
	questions: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.Optional(Type.String({ maxLength: 80 })),
				question: Type.String({ maxLength: 1000 }),
				reason: Type.Optional(Type.String({ maxLength: 1000 })),
			}),
			{ maxItems: 10, description: "blocked: what the user must answer" },
		),
	),
	candidates: Type.Optional(
		Type.Array(
			Type.Object({
				kind: Type.String({ description: `One of ${HANDOFF_CANDIDATE_KINDS.join(", ")}` }),
				title: Type.String({ maxLength: 200 }),
				body: Type.String({
					maxLength: HANDOFF_CANDIDATE_BODY_MAX,
					description: "The note text, the Wiki change, or why the Zotero item is worth keeping",
				}),
				target: Type.Optional(
					Type.String({ maxLength: 400, description: "wiki-update: the page or note to change" }),
				),
				zotero: Type.Optional(zoteroItem),
				sources: Type.Optional(
					Type.Array(evidenceItem, { maxItems: 10, description: "What the candidate rests on" }),
				),
			}),
			{
				maxItems: HANDOFF_CANDIDATES_MAX,
				description:
					"Things worth keeping that you may not write yourself. Each needs at least one valid source; the main session shows them to the user, who decides whether they are written.",
			},
		),
	),
});

export interface HandoffReportDetails {
	stored: boolean;
	verdict: HandoffVerdict;
	submissions?: number;
	droppedFindings: number;
	dropped: HandoffDroppedFinding[];
	rejectedEvidence: string[];
	/** 收下的候选条数与被丢弃的候选（序号与原因）。 */
	candidates: number;
	droppedCandidates: string[];
}

function droppedLines(evaluated: EvaluatedReport, droppedCandidates: readonly string[]): string[] {
	const lines = evaluated.dropped.map(
		(item) => `- finding #${item.index + 1} "${item.summary}": ${item.reason}`,
	);
	const rejected = evaluated.rejectedEvidence.map((reason) => `- report evidence rejected: ${reason}`);
	return [...lines, ...rejected, ...droppedCandidates.map((reason) => `- ${reason} dropped`)];
}

/** 子 bot 交回报的宿主工具（只给有 bot 身份的子会话；进 ALWAYS_CHILD_TOOLS 才到得了模型手里）。 */
export function makeHandoffReportTool(deps: BotRunDeps): ToolDefinition<typeof handoffReportParams> {
	return {
		name: HANDOFF_REPORT_TOOL,
		label: "Handoff Report",
		description:
			"Hand your result back to the dispatcher. Verdict is exactly one of pass, issue, blocked. Every report needs at least one evidence item; each finding needs its own evidence, and findings without valid evidence are discarded and counted. File evidence must point to an existing file. Research notes, Wiki changes and Zotero items you want kept go in candidates, each with its sources (a Zotero item also needs its zotero fields); they are written only if the user agrees in the main session. You may call it again; the last accepted report counts.",
		promptSnippet: "handoff_report({verdict,summary,evidence,findings,questions})",
		parameters: handoffReportParams,
		execute: async (_id, input, _signal, _onUpdate, ctx): Promise<AgentToolResult<HandoffReportDetails>> => {
			const runId = deps.bots?.runs.liveIdentity(ctx.sessionManager.getSessionId())?.runId;
			const recorder = deps.bots?.runs.handoffs;
			if (!runId || !recorder?.isOpen(runId))
				throw new Error("handoff-missing: this run has no task brief to report against");
			// 结论按宿主看到的工具成败核一遍：检索全失败时不照收 bot 自报的 pass（T685）。
			const checked = verifiedVerdict(input.verdict, retrievalOutcome(ctx.sessionManager.getBranch()));
			const report = checked.note
				? { ...input, verdict: checked.verdict, summary: `${checked.note}\n${input.summary}`.slice(0, 4000) }
				: input;
			const outcome = await recorder.submit(runId, report);
			const evaluated = outcome.evaluated;
			const droppedCandidates = outcome.candidates.dropped;
			const notes = droppedLines(evaluated, droppedCandidates);
			if (!outcome.stored)
				throw new Error(
					[
						"handoff-report-rejected: the report has no valid evidence, so it was not recorded. Add at least one evidence item and call handoff_report again.",
						...notes,
					].join("\n"),
				);
			const submissions = outcome.record.report?.submissions ?? 1;
			const kept = outcome.candidates.candidates.length;
			const head = `${checked.note ? `${checked.note}\n` : ""}Handoff report recorded (verdict: ${report.verdict}, accepted submission ${submissions}). Kept ${evaluated.findings.length} finding(s); dropped ${evaluated.droppedFindings} without valid evidence.${kept ? ` Kept ${kept} candidate(s); nothing was written: the user decides in the main session.` : ""}`;
			const tail = notes.length
				? "Call handoff_report again with evidence for the dropped findings if they matter; the last accepted report counts."
				: "";
			return {
				content: [{ type: "text", text: [head, ...notes, tail].filter(Boolean).join("\n") }],
				details: {
					stored: true,
					verdict: report.verdict,
					submissions,
					droppedFindings: evaluated.droppedFindings,
					dropped: evaluated.dropped,
					rejectedEvidence: evaluated.rejectedEvidence,
					candidates: kept,
					droppedCandidates,
				},
			};
		},
	};
}
