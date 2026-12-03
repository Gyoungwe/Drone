import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { hostText } from "../reply-language";

const statusParams = Type.Object({
	text: Type.String({ minLength: 1, maxLength: 60, description: "Current action, in the user's language." }),
	kind: Type.Optional(Type.Union([Type.Literal("plan"), Type.Literal("update"), Type.Literal("summary")])),
	detail: Type.Optional(Type.String({ maxLength: 400, description: "Public plan or progress note." })),
	next: Type.Optional(Type.String({ maxLength: 160, description: "Next visible action." })),
	phase: Type.Optional(
		Type.Union(
			[
				"planning",
				"literature-search",
				"knowledge-search",
				"web-search",
				"reading",
				"verification",
				"synthesis",
				"deposit",
				"archive",
				"skill-evolution",
				"other",
			].map((phase) => Type.Literal(phase)),
		),
	),
});

export interface StatusToolDetails {
	status: string;
	phase: string;
	uiOnly: true;
	detail?: string;
	next?: string;
	kind?: "plan" | "update" | "summary";
}

/** Host-owned live status tool; the transcript and subagent progress read its details by name. */
export function makeStatusTool(): ToolDefinition<typeof statusParams> {
	return {
		name: "set_status",
		label: "Set Live Status",
		description:
			"Update the user-visible live status: a short plan/update before a substantial tool batch, a summary after it. Concrete and present-tense; no hidden reasoning, conclusions, confidence or percentages; no status-only loops.",
		promptSnippet: "set_status({text, kind?, phase?, detail?, next?})",
		parameters: statusParams,
		execute: async (_id, params): Promise<AgentToolResult<StatusToolDetails>> => {
			const status = params.text.replace(/\s+/g, " ").trim();
			const kind = params.kind;
			return {
				content: [{ type: "text", text: `${hostText("状态已更新：", "Status updated: ")}${status}` }],
				details: {
					status,
					phase: params.phase ?? "other",
					uiOnly: true,
					...(kind ? { kind } : {}),
					...(params.detail ? { detail: params.detail.trim() } : {}),
					...(params.next ? { next: params.next.trim() } : {}),
				},
			};
		},
	};
}
