import type { HandoffDroppedFinding, HandoffVerdict } from "@drone/shared";
import { Type } from "typebox";
import type { BotRunDeps } from "../bots/run-tracker";
import type { AgentToolResult, ToolDefinition } from "../session-engine/sdk";
import type { EvaluatedReport } from "./evidence";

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
});

export interface HandoffReportDetails {
	stored: boolean;
	verdict: HandoffVerdict;
	submissions?: number;
	droppedFindings: number;
	dropped: HandoffDroppedFinding[];
	rejectedEvidence: string[];
}

function droppedLines(evaluated: EvaluatedReport): string[] {
	const lines = evaluated.dropped.map(
		(item) => `- finding #${item.index + 1} "${item.summary}": ${item.reason}`,
	);
	const rejected = evaluated.rejectedEvidence.map((reason) => `- report evidence rejected: ${reason}`);
	return [...lines, ...rejected];
}

/** 子 bot 交回报的宿主工具（只给有 bot 身份的子会话；进 ALWAYS_CHILD_TOOLS 才到得了模型手里）。 */
export function makeHandoffReportTool(deps: BotRunDeps): ToolDefinition<typeof handoffReportParams> {
	return {
		name: HANDOFF_REPORT_TOOL,
		label: "Handoff Report",
		description:
			"Hand your result back to the dispatcher. Verdict is exactly one of pass, issue, blocked. Every report needs at least one evidence item; each finding needs its own evidence, and findings without valid evidence are discarded and counted. File evidence must point to an existing file. You may call it again; the last accepted report counts.",
		promptSnippet: "handoff_report({verdict,summary,evidence,findings,questions})",
		parameters: handoffReportParams,
		execute: async (_id, input, _signal, _onUpdate, ctx): Promise<AgentToolResult<HandoffReportDetails>> => {
			const runId = deps.bots?.runs.liveIdentity(ctx.sessionManager.getSessionId())?.runId;
			const recorder = deps.bots?.runs.handoffs;
			if (!runId || !recorder?.isOpen(runId))
				throw new Error("handoff-missing: this run has no task brief to report against");
			const outcome = await recorder.submit(runId, input);
			const evaluated = outcome.evaluated;
			const notes = droppedLines(evaluated);
			if (!outcome.stored)
				throw new Error(
					[
						"handoff-report-rejected: the report has no valid evidence, so it was not recorded. Add at least one evidence item and call handoff_report again.",
						...notes,
					].join("\n"),
				);
			const submissions = outcome.record.report?.submissions ?? 1;
			const head = `Handoff report recorded (verdict: ${input.verdict}, accepted submission ${submissions}). Kept ${evaluated.findings.length} finding(s); dropped ${evaluated.droppedFindings} without valid evidence.`;
			const tail = notes.length
				? "Call handoff_report again with evidence for the dropped findings if they matter; the last accepted report counts."
				: "";
			return {
				content: [{ type: "text", text: [head, ...notes, tail].filter(Boolean).join("\n") }],
				details: {
					stored: true,
					verdict: input.verdict,
					submissions,
					droppedFindings: evaluated.droppedFindings,
					dropped: evaluated.dropped,
					rejectedEvidence: evaluated.rejectedEvidence,
				},
			};
		},
	};
}
