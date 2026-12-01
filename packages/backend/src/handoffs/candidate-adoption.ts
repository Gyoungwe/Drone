import { createHash } from "node:crypto";
import type { HandoffCandidate, HandoffRecord } from "@drone/shared";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { CandidateWrite } from "./candidates";
import { noteSlug, noteText, RESEARCH_NOTES_DIR, writeResearchNote } from "./note-writer";
import { canonicalJson } from "./signature";
import { describeZoteroFields, ZOTERO_SAVE_TOOL, zoteroOutcome, zoteroSaveParams } from "./zotero-candidate";

/**
 * 采纳一条候选时宿主做什么（T678）：研究笔记由宿主写进 research-notes/；带结构化字段的 Zotero 条目由宿主
 * 按声明的字段组装参数，经主会话的 research_zotero_save 发出（插件照旧在写之前经宿主确认窗问用户）；
 * T676 的自由文本 Zotero 旧候选不能存进 Zotero，只能存成研究笔记；Wiki 建议照旧由主会话提交为待审建议。
 */

export type Adoption = "note" | "legacy-note" | "zotero" | "wiki";

export function adoptionOf(candidate: HandoffCandidate): Adoption {
	if (candidate.kind === "wiki-update") return "wiki";
	if (candidate.kind === "research-note") return "note";
	return candidate.zotero ? "zotero" : "legacy-note";
}

const NOTE_ALLOW = `Allow: Drone writes it as a new file in ${RESEARCH_NOTES_DIR}/ of this project (named after the title, never overwriting a file) and records that you adopted it. Deny leaves it waiting for you, and nothing is written.`;

/** 确认窗里说明「允许」之后宿主会做的事。 */
export function adoptionNotice(candidate: HandoffCandidate): string[] {
	const adoption = adoptionOf(candidate);
	if (adoption === "zotero" && candidate.zotero)
		return [
			`Zotero fields sent (only these): ${describeZoteroFields(candidate.zotero)}`,
			"This sends the item outside Drone, to your Zotero library; Zotero asks you again before it writes.",
			"Allow sends exactly these fields and records that you adopted it once Zotero saved it. Deny leaves it waiting for you, and nothing is sent.",
		];
	if (adoption === "legacy-note")
		return [
			"This older candidate has no structured Zotero fields, so it cannot be saved to Zotero; it can only be kept as a research note.",
			NOTE_ALLOW,
		];
	if (adoption === "note") return [NOTE_ALLOW];
	return [
		"Allow records that you adopted it; the main session then submits it as a pending Wiki proposal. Deny leaves it waiting for you, and nothing is written.",
	];
}

/** 宿主写研究笔记：路径与全文都由宿主定。 */
async function writeNote(
	ctx: Pick<ExtensionToolContext, "cwd">,
	record: HandoffRecord,
	candidate: HandoffCandidate,
	number: number,
): Promise<CandidateWrite> {
	const written = await writeResearchNote(
		ctx.cwd,
		noteSlug(candidate.title),
		noteText(record, candidate, number),
	);
	return {
		written,
		message: `The user adopted candidate #${number}. Drone wrote it to ${written.path} (sha256 ${written.sha256}). Do not write it again or anywhere else; tell the user where it is.`,
	};
}

/** 宿主组装 Zotero 参数并经主会话的写工具发出；没存进去（用户在 Zotero 确认窗里拒绝、没有写通道、出错）什么都不记。 */
async function sendToZotero(
	ctx: Pick<ExtensionToolContext, "executeTool">,
	candidate: HandoffCandidate,
	number: number,
): Promise<CandidateWrite> {
	if (!candidate.zotero) throw new Error(`handoff-candidate-unstructured: candidate #${number}`);
	const params = zoteroSaveParams(candidate.zotero);
	const outcome = zoteroOutcome(await ctx.executeTool(ZOTERO_SAVE_TOOL, params));
	if (!outcome.saved)
		return {
			pending: `Zotero did not save candidate #${number} (${outcome.reason}); it stays pending and nothing was recorded. Do not call ${ZOTERO_SAVE_TOOL} for it yourself.`,
		};
	const sha256 = createHash("sha256").update(canonicalJson(params), "utf8").digest("hex");
	return {
		written: { sha256, ...(outcome.zoteroKey ? { zoteroKey: outcome.zoteroKey } : {}) },
		message: `The user adopted candidate #${number}; Drone sent its declared fields to Zotero (status ${outcome.status}${outcome.zoteroKey ? `, item ${outcome.zoteroKey}` : ""}). Do not save it again.`,
	};
}

/** 宿主替用户写出一条采纳的候选（Wiki 建议不在这里写）。 */
export function hostWrite(
	adoption: Exclude<Adoption, "wiki">,
	ctx: Pick<ExtensionToolContext, "cwd" | "executeTool">,
	record: HandoffRecord,
	candidate: HandoffCandidate,
	number: number,
): Promise<CandidateWrite> {
	return adoption === "zotero"
		? sendToZotero(ctx, candidate, number)
		: writeNote(ctx, record, candidate, number);
}
