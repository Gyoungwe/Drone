import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTurnHarnessOverride, renderCustomPromptAppendix } from "../custom-override/runtime.ts";
import { boundedText, customRecords } from "./branch.ts";
import { checkpointFromBranch } from "./checkpoint-builder.ts";
import {
	ANSWER_MODE_CUSTOM_TYPE,
	ANSWER_MODE_DELTA_CUSTOM_TYPE,
	ANSWER_MODES,
	type AnswerMode,
	answerModeContract,
	checkpointFingerprint,
	contractFingerprint,
	HARNESS_CHECKPOINT_CUSTOM_TYPE,
	HARNESS_CHECKPOINT_ENTRY,
	HARNESS_CONTRACT_ENTRY,
	type HarnessContractFingerprint,
	renderHarnessCheckpoint,
	renderHarnessPromptLayer,
	resolveAnswerMode,
	resolveHarnessModelFamily,
} from "./contract.ts";
import { resolveBranchObjective } from "./goal-carry.ts";

export { checkpointFromBranch } from "./checkpoint-builder.ts";

const ANSWER_MODE_LABEL: Record<AnswerMode, string> = {
	auto: "自动判断 / auto",
	quick: "快速问答 / quick",
	academic: "学术回答 / academic",
};

export const HARNESS_PROMPT_SECTION = "drone-harness";

export interface PromptExtensionOptions {
	getSkills?: (ctx: ExtensionContext) => readonly string[];
	familyPrompt?: boolean;
}

type CachedCheckpointMessage = {
	role: "custom";
	customType: string;
	display: boolean;
	content: string;
	details: unknown;
	timestamp: number;
};

interface PromptState {
	objective: string;
	objectiveSourceId?: string;
	objectiveInherited: boolean;
	epoch: number;
	needsCheckpoint: boolean;
	lastCheckpoint: string;
	lastContract: string;
	cachedMessage?: CachedCheckpointMessage;
	activeSessionId: string;
	shutDown: boolean;
	answerMode: AnswerMode;
	turnAnswerMode: Exclude<AnswerMode, "auto">;
}

function resetPromptState(state: PromptState, ctx: ExtensionContext): void {
	state.shutDown = false;
	state.activeSessionId = ctx.sessionManager.getSessionId();
	const branch = ctx.sessionManager.getBranch();
	const resolved = resolveBranchObjective(branch);
	state.objective = resolved.objective;
	state.objectiveSourceId = resolved.sourceEntryId;
	state.objectiveInherited = resolved.inherited;
	state.epoch = branch.filter((entry) => entry.type === "compaction").length;
	state.needsCheckpoint = true;
	state.lastCheckpoint = "";
	state.cachedMessage = undefined;
	const records = customRecords(branch).reverse();
	const saved = records.find((entry) => entry.customType === HARNESS_CONTRACT_ENTRY);
	state.lastContract =
		boundedText((saved?.data as { fingerprint?: unknown } | undefined)?.fingerprint, 64) ?? "";
	const savedMode = records.find((entry) => entry.customType === ANSWER_MODE_CUSTOM_TYPE)?.data as
		| { mode?: unknown }
		| undefined;
	state.answerMode = ANSWER_MODES.includes(savedMode?.mode as AnswerMode)
		? (savedMode?.mode as AnswerMode)
		: "auto";
	state.turnAnswerMode = state.answerMode === "academic" ? "academic" : "quick";
}

interface ContractTool {
	readonly name: string;
	readonly description?: string;
	readonly parameters?: unknown;
	readonly exposure?: unknown;
}

interface ContractToolsApi {
	getAllTools?: () => readonly ContractTool[];
	getActiveTools?: () => readonly string[];
	getCommands?: () => readonly { name: string }[];
}

interface ContractContext {
	readonly model?: { readonly provider?: string; readonly id?: string };
}

export function computeContract(
	pi: ContractToolsApi,
	ctx: ContractContext,
	combinedPrompt: string,
	skills: readonly string[],
): HarnessContractFingerprint {
	const empty = { version: 1 as const, provider: "", model: "", tools: [], capabilities: [], skills: [] };
	const allTools = pi.getAllTools?.() ?? [];
	const activeSnapshot = pi.getActiveTools?.();
	const activeToolNames = activeSnapshot === undefined ? undefined : [...new Set(activeSnapshot)].sort();
	const contract: HarnessContractFingerprint = {
		version: 1,
		provider: ctx.model?.provider ?? "unknown",
		model: ctx.model?.id ?? "unknown",
		system: contractFingerprint({ ...empty, system: combinedPrompt }),
		tools: allTools
			.map(
				(tool) =>
					`${tool.name}:${contractFingerprint({ ...empty, system: JSON.stringify({ description: tool.description, parameters: tool.parameters, exposure: tool.exposure }) })}`,
			)
			.sort(),
		...(activeToolNames !== undefined
			? {
					activeToolCount: activeToolNames.length,
					activeToolsHash: createHash("sha256").update(activeToolNames.join("\n")).digest("hex").slice(0, 16),
					activeToolNames,
					deferredToolCount: Math.max(0, allTools.length - activeToolNames.length),
				}
			: {}),
		capabilities: (pi.getCommands?.() ?? []).map((command) => command.name).sort(),
		skills: [...skills].sort(),
		fingerprint: "",
	};
	contract.fingerprint = contractFingerprint(contract);
	return contract;
}

function handlePromptBeforeAgentStart(
	pi: ExtensionAPI,
	options: PromptExtensionOptions,
	state: PromptState,
	event: {
		messageType?: string;
		prompt?: string;
		systemPrompt?: string;
		systemPromptOptions?: { sections: Record<string, string> };
	},
	ctx: ExtensionContext,
) {
	const userPrompt = event.messageType === "user" ? event.prompt : undefined;
	if (userPrompt !== undefined) {
		const branch = ctx.sessionManager.getBranch();
		const resolved = resolveBranchObjective(branch, userPrompt);
		if (resolved.cleared) {
			state.objective = "";
			state.objectiveSourceId = undefined;
			state.objectiveInherited = false;
			state.needsCheckpoint = true;
		} else if (resolved.inherited && state.objective) {
			state.objectiveSourceId = state.objectiveSourceId ?? resolved.sourceEntryId;
			state.objectiveInherited = true;
			state.needsCheckpoint = true;
		} else if (resolved.objective && resolved.objective !== state.objective) {
			state.objective = resolved.objective;
			state.objectiveSourceId = resolved.sourceEntryId;
			state.objectiveInherited = resolved.inherited;
			state.needsCheckpoint = true;
		}
	}
	state.turnAnswerMode = resolveAnswerMode(userPrompt ?? state.objective, state.answerMode);
	const skills = options.getSkills?.(ctx) ?? [];
	const family =
		options.familyPrompt === false ? null : resolveHarnessModelFamily(ctx.model?.provider, ctx.model?.id);
	const baseLayer = renderHarnessPromptLayer(family, skills);
	const customAppendix = renderCustomPromptAppendix(getTurnHarnessOverride(pi).effective);
	const layer = [baseLayer, customAppendix].filter(Boolean).join("\n\n");
	const useSections = Boolean(event.systemPromptOptions?.sections);
	if (useSections && event.systemPromptOptions)
		event.systemPromptOptions.sections[HARNESS_PROMPT_SECTION] = layer;
	const combinedPrompt = [event.systemPrompt, layer].filter(Boolean).join("\n\n");
	const contract = computeContract(pi, ctx, combinedPrompt, skills);
	if (contract.fingerprint !== state.lastContract) {
		state.lastContract = contract.fingerprint;
		pi.appendEntry(HARNESS_CONTRACT_ENTRY, contract);
	}
	return useSections ? undefined : { systemPrompt: combinedPrompt };
}

function buildAnswerModeDeltaMessage(state: PromptState): CachedCheckpointMessage | undefined {
	if (state.turnAnswerMode !== "academic" && state.answerMode === "auto") return undefined;
	return {
		role: "custom",
		customType: ANSWER_MODE_DELTA_CUSTOM_TYPE,
		display: false,
		content: answerModeContract(state.turnAnswerMode),
		details: { version: 1, mode: state.turnAnswerMode },
		timestamp: Date.now(),
	};
}

function handlePromptContext(
	pi: ExtensionAPI,
	state: PromptState,
	messages: readonly Record<string, unknown>[],
	ctx: ExtensionContext,
) {
	const cleaned = messages.filter(
		(message) => !(message.role === "custom" && message.customType === ANSWER_MODE_DELTA_CUSTOM_TYPE),
	);
	const stripped = cleaned.length !== messages.length;
	const modeDelta = buildAnswerModeDeltaMessage(state);
	const branch = ctx.sessionManager.getBranch();
	const activeTools = pi.getActiveTools?.();
	const checkpoint = checkpointFromBranch(
		state.objective,
		state.epoch,
		branch,
		activeTools,
		state.objectiveSourceId,
	);
	const hasWork =
		checkpoint.findings.length > 0 ||
		(checkpoint.pendingItems?.length ?? 0) > 0 ||
		(state.objectiveInherited && Boolean(state.objective));
	let checkpointMessage: CachedCheckpointMessage | undefined;
	if (state.epoch <= 0 && !hasWork) {
		state.cachedMessage = undefined;
		state.needsCheckpoint = false;
	} else {
		const fingerprint = checkpointFingerprint(checkpoint);
		if (!state.needsCheckpoint && fingerprint === state.lastCheckpoint && state.cachedMessage) {
			const present = cleaned.some(
				(message) =>
					message.role === "custom" &&
					message.customType === HARNESS_CHECKPOINT_CUSTOM_TYPE &&
					(message.details as { fingerprint?: string } | undefined)?.fingerprint === fingerprint,
			);
			if (!present) checkpointMessage = state.cachedMessage;
		} else {
			state.lastCheckpoint = fingerprint;
			state.needsCheckpoint = false;
			const message: CachedCheckpointMessage = {
				role: "custom",
				customType: HARNESS_CHECKPOINT_CUSTOM_TYPE,
				display: false,
				content: renderHarnessCheckpoint(checkpoint),
				details: { version: 1, epoch: state.epoch, fingerprint, sources: checkpoint.sources },
				timestamp: Date.now(),
			};
			state.cachedMessage = message;
			pi.appendEntry(HARNESS_CHECKPOINT_ENTRY, checkpoint);
			checkpointMessage = message;
		}
	}
	if (!stripped && !checkpointMessage && !modeDelta) return undefined;
	const appended = [checkpointMessage, modeDelta].filter(
		(entry): entry is CachedCheckpointMessage => entry !== undefined,
	);
	return { messages: [...cleaned, ...appended] };
}

/**
 * Registers the harness prompt layer, `/answer-mode`, contract fingerprinting,
 * and rolling context checkpoint projection.
 */
export function registerPromptExtension(pi: ExtensionAPI, options: PromptExtensionOptions = {}): void {
	const state: PromptState = {
		objective: "",
		objectiveInherited: false,
		epoch: 0,
		needsCheckpoint: true,
		lastCheckpoint: "",
		lastContract: "",
		activeSessionId: "",
		shutDown: false,
		answerMode: "auto",
		turnAnswerMode: "quick",
	};
	const sessionId = (ctx: ExtensionContext): string | undefined => {
		try {
			const id = ctx.sessionManager.getSessionId();
			if (!state.activeSessionId && !state.shutDown) state.activeSessionId = id;
			return id === state.activeSessionId ? id : undefined;
		} catch {
			return undefined;
		}
	};
	const safeReset = (_event: unknown, ctx: ExtensionContext) => {
		try {
			resetPromptState(state, ctx);
		} catch {
			// best effort restore
		}
	};

	pi.registerCommand("answer-mode", {
		description: "回答模式：auto（自动判断）/ quick（快速问答）/ academic（学术回答）",
		handler: async (args: string, ctx: ExtensionContext) => {
			const requested = String(args || "")
				.trim()
				.toLowerCase();
			if (requested) {
				if (!ANSWER_MODES.includes(requested as AnswerMode)) {
					ctx.ui?.notify?.(`未知回答模式「${requested}」，可选 auto / quick / academic`, "warning");
					return;
				}
				state.answerMode = requested as AnswerMode;
				if (state.answerMode !== "auto") state.turnAnswerMode = state.answerMode;
				pi.appendEntry(ANSWER_MODE_CUSTOM_TYPE, { mode: state.answerMode });
			}
			ctx.ui?.notify?.(`回答模式：${ANSWER_MODE_LABEL[state.answerMode]}`, "info");
		},
	});
	pi.on("session_start", safeReset);
	pi.on("session_tree", safeReset);
	pi.on("session_shutdown", () => {
		state.shutDown = true;
		state.activeSessionId = "";
		state.cachedMessage = undefined;
		state.needsCheckpoint = true;
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (!sessionId(ctx)) return;
		try {
			return handlePromptBeforeAgentStart(pi, options, state, event, ctx);
		} catch {
			return undefined;
		}
	});
	pi.on("session_compact", () => {
		state.epoch += 1;
		state.needsCheckpoint = true;
	});
	pi.on("context", (event, ctx) => {
		if (!sessionId(ctx)) return undefined;
		try {
			return handlePromptContext(pi, state, event.messages as unknown as Record<string, unknown>[], ctx) as
				| { messages: typeof event.messages }
				| undefined;
		} catch {
			return undefined;
		}
	});
}
