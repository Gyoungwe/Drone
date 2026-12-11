import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SummaryCompletion } from "../briefs/service.ts";
import type { ModelSettings } from "../models/settings.ts";
import { summarizeMemoryProposal } from "./memory-proposal-summary.ts";
import type { BoolClassifier } from "./recall-candidates.ts";
import { emitBoolDecisionCorpus } from "./recall-corpus-bridge.ts";
import {
	appendMemoryProposalSkip,
	type inspectTurnMessages,
	resolveDecisionEngine,
} from "./recall-telemetry.ts";
import {
	doubleScrubRecall,
	MEMORY_PROPOSAL_CHANNEL,
	MEMORY_PROPOSAL_ENTRY,
	MEMORY_QUESTIONS,
	type MemoryProposalEvent,
	type MemoryProposalSkipReason,
	type TurnRecallTrace,
} from "./recall-types.ts";

export interface ProposalGateInput {
	readonly userPrompt: string;
	readonly assistantSummary: string;
	readonly toolsUsed: readonly string[];
	readonly roundsSinceLastProposal: number;
	readonly compactionMilestone?: boolean;
}

const CONTINUATIONS =
	/^(?:继续|接着|往下|都补上|补上|就这样|好的|好|收到|嗯|ok|okay|continue|go on|proceed)[。！!？?、,.，\s]*$/iu;
const DEFINITION_QUESTION =
	/^(?:[\p{L}\p{N}._+-]{1,12}|.{1,12})\s*(?:是什么|是啥|何谓|什么意思|指什么|what\s+is|define\b)/iu;
const MILESTONE_TOOL = /(?:deliver|review|verify|commit|artifact|export|publish|finalize)/iu;
const MILESTONE_TEXT =
	/(?:结论|决定|确认采用|已完成|审查通过|验证通过|交付|提交成功|commit\b|review\s+passed)/iu;

function substantiveOutcome(text: string): boolean {
	return [...text.trim()].length >= 40 && MILESTONE_TEXT.test(text);
}

function milestone(input: ProposalGateInput): boolean {
	return (
		input.compactionMilestone === true ||
		input.toolsUsed.some((tool) => MILESTONE_TOOL.test(tool)) ||
		substantiveOutcome(input.assistantSummary)
	);
}

/** Returns a safe, data-free reason code when a turn should not create a memory proposal. */
export function memoryProposalSkipReason(input: ProposalGateInput): MemoryProposalSkipReason | undefined {
	const prompt = input.userPrompt.trim().replaceAll(/\s+/gu, " ");
	const short = [...prompt].length < 8;
	const followUp = CONTINUATIONS.test(prompt);
	const definition = DEFINITION_QUESTION.test(prompt);
	const hasMilestone = milestone(input);
	if ((definition || ((short || followUp) && !substantiveOutcome(input.assistantSummary))) && !hasMilestone)
		return "low-information";
	if (input.roundsSinceLastProposal < 5 && !hasMilestone) return "cooldown";
	return undefined;
}

export function proposalHistoryState(branch: readonly unknown[]): {
	readonly roundsSinceLastProposal: number;
	readonly compactionMilestone: boolean;
} {
	let roundsSinceLastProposal = 0;
	let compactionMilestone = false;
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index] as {
			type?: unknown;
			customType?: unknown;
			message?: { role?: unknown };
		} | null;
		if (entry?.type === "custom" && entry.customType === MEMORY_PROPOSAL_ENTRY)
			return { roundsSinceLastProposal, compactionMilestone };
		if (entry?.type === "compaction") compactionMilestone = true;
		if (entry?.type === "message" && entry.message?.role === "user") roundsSinceLastProposal += 1;
	}
	return { roundsSinceLastProposal: Number.MAX_SAFE_INTEGER, compactionMilestone };
}

export async function createMemoryProposal(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	settings: ModelSettings,
	trace: TurnRecallTrace,
	turn: ReturnType<typeof inspectTurnMessages>,
	proposalPrompt: string,
	proposalSummary: string,
	classify: BoolClassifier,
	summaryCompleteOverride?: SummaryCompletion,
): Promise<void> {
	const toolsUsedText = doubleScrubRecall(turn.toolsUsed.join(", "), 200);
	const startedAt = Date.now();
	const verdicts = await classify(
		{ userSummary: trace.userPrompt, assistantSummary: turn.assistantSummary, toolsUsed: toolsUsedText },
		MEMORY_QUESTIONS,
	).catch(() => undefined);
	if (!verdicts) return;
	const proposalTraceId = randomUUID();
	const lowConf = Object.values(verdicts).some((verdict) => verdict.confidence < 0.75);
	emitBoolDecisionCorpus(pi, {
		traceId: proposalTraceId,
		question: "memory-write-gate.v1",
		modelLabel: settings.jev
			? `${settings.jev.provider}/${settings.jev.resolvedModel ?? settings.jev.model}`
			: "jev-latest",
		engine: resolveDecisionEngine(settings),
		latencyMs: Date.now() - startedAt,
		input: {
			userSummary: trace.userPrompt,
			assistantSummary: turn.assistantSummary,
			toolsUsed: toolsUsedText,
		},
		verdicts,
		lowConf,
		fallbackValues: { worthMemory: false, worthVault: false },
	});
	if (lowConf) return;
	const worthMemory = verdicts.worthMemory?.value === true;
	const worthVault = verdicts.worthVault?.value === true;
	if (!worthMemory && !worthVault) return;
	const fallbackModel =
		ctx.model?.provider && ctx.model?.id ? { provider: ctx.model.provider, model: ctx.model.id } : undefined;
	const draft = await summarizeMemoryProposal(
		ctx.modelRegistry,
		settings,
		{
			userPrompt: proposalPrompt,
			assistantSummary: proposalSummary,
			toolsUsed: turn.toolsUsed,
			worthMemory,
			worthVault,
		},
		{
			...(summaryCompleteOverride ? { complete: summaryCompleteOverride } : {}),
			...(fallbackModel ? { fallbackModel } : {}),
		},
	);
	if (!draft?.suggestedTitle || !draft.suggestedContent) {
		appendMemoryProposalSkip(pi, "summary-unavailable");
		return;
	}
	const proposal: MemoryProposalEvent = { v: 1, traceId: proposalTraceId, worthMemory, worthVault, ...draft };
	pi.appendEntry(MEMORY_PROPOSAL_ENTRY, proposal);
	pi.events.emit(MEMORY_PROPOSAL_CHANNEL, proposal);
}
