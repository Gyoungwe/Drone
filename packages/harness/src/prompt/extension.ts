import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assessTaskDelivery, renderDeliveryStatus } from "../delivery/index.ts";
import {
	boundedText,
	contentText,
	customRecords,
	type HarnessCustomRecord,
	type HarnessTaskSummary,
	latestUserObjective,
	record,
	taskViewFromBranch,
} from "./branch.ts";
import {
	ANSWER_MODE_CUSTOM_TYPE,
	ANSWER_MODES,
	type AnswerMode,
	checkpointFingerprint,
	contractFingerprint,
	HARNESS_CHECKPOINT_CUSTOM_TYPE,
	HARNESS_CHECKPOINT_ENTRY,
	HARNESS_CONTRACT_ENTRY,
	HARNESS_STATUS_CUSTOM_TYPE,
	HARNESS_UNIT_ENTRY,
	type HarnessCheckpoint,
	type HarnessContractFingerprint,
	type HarnessPosture,
	type HarnessSourceRef,
	renderHarnessCheckpoint,
	renderHarnessPromptLayer,
	resolveAnswerMode,
	resolveHarnessModelFamily,
} from "./contract.ts";

const ANSWER_MODE_LABEL: Record<AnswerMode, string> = {
	auto: "自动判断 / auto",
	quick: "快速问答 / quick",
	academic: "学术回答 / academic",
};

const DEFAULT_POSTURE: HarnessPosture = {
	effort: "normal",
	delegation: "standard",
	autonomy: "balanced",
	mode: "execute",
};

export const HARNESS_PROMPT_SECTION = "drone-harness";

export interface PromptExtensionOptions {
	getPosture?: (ctx: ExtensionContext) => HarnessPosture;
	getSkills?: (ctx: ExtensionContext) => readonly string[];
	familyPrompt?: boolean;
}

function pathValues(task: HarnessTaskSummary): string[] {
	const paths = [
		...(task.writeRoots ?? []),
		...task.milestones.map((milestone) => milestone.acceptance.path),
		...task.operations.map((operation) => operation.artifact?.path),
		...task.actions.map((action) => action.file?.path),
	];
	return [...new Set(paths)]
		.filter((path): path is string => typeof path === "string" && path.length > 0 && path.length <= 512)
		.slice(0, 8);
}

function sourceRef(message: HarnessCustomRecord, kind: HarnessSourceRef["kind"]): HarnessSourceRef {
	return {
		kind,
		id: boundedText(message.id, 120),
		label: message.customType,
		timestamp: boundedText(message.timestamp, 80),
	};
}

/** Existing durable records are facts; this projection is navigation, never evidence. */
export function checkpointFromBranch(
	objective: string,
	epoch: number,
	branch: readonly unknown[],
): HarnessCheckpoint {
	const messages = customRecords(branch);
	const view = taskViewFromBranch(branch);
	const task = view?.tasks.find((item) => item.id === view.activeTaskId);
	const findings: string[] = [];
	const sources: HarnessSourceRef[] = [];
	for (const [customType, kind] of [
		["drone-task-status", "task"],
		["todo-reminder", "todo"],
		["drone-subagent-result", "subagent"],
	] as const) {
		const message = [...messages]
			.reverse()
			.find(
				(item) =>
					item.customType === customType ||
					(kind === "task" && String(item.customType).startsWith("plugin-notice:")),
			);
		if (!message) continue;
		const content = contentText(message.content);
		if (content) findings.push(`${customType}: ${content}`);
		sources.push(sourceRef(message, kind));
	}
	for (const value of [...branch].reverse()) {
		const entry = record(value);
		if (entry?.type === "compaction" || entry?.type === "branch_summary") {
			sources.push({
				kind: "compaction",
				id: boundedText(entry.id, 120),
				label: String(entry.type),
				timestamp: boundedText(entry.timestamp, 80),
			});
			break;
		}
	}
	if (task?.reason) findings.unshift(`task reason: ${task.reason}`);
	if (view && task) findings.push(renderDeliveryStatus(assessTaskDelivery(view)));
	return {
		version: 1,
		epoch: Math.max(0, Math.floor(epoch)),
		objective:
			boundedText(objective) ??
			task?.goal ??
			latestUserObjective(branch) ??
			"Continue the current user request.",
		deliverables:
			task?.milestones
				.filter((milestone) => milestone.state !== "completed")
				.map(
					(milestone) =>
						`${milestone.title}${milestone.acceptance.path ? `: ${milestone.acceptance.path}` : ""}`,
				)
				.slice(0, 8) ?? [],
		findings: findings.slice(0, 8),
		workState: task?.state ?? "in_progress",
		nextMove:
			boundedText(task?.remainingSummary) ??
			"Continue the current request and verify the next observable result.",
		relevantFiles: task ? pathValues(task) : [],
		sources,
	};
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
	epoch: number;
	needsCheckpoint: boolean;
	lastCheckpoint: string;
	lastContract: string;
	cachedMessage?: CachedCheckpointMessage;
	activeSessionId: string;
	shutDown: boolean;
	answerMode: AnswerMode;
}

function resetPromptState(state: PromptState, ctx: ExtensionContext): void {
	state.shutDown = false;
	state.activeSessionId = ctx.sessionManager.getSessionId();
	const branch = ctx.sessionManager.getBranch();
	state.objective = latestUserObjective(branch) ?? "";
	state.epoch = branch.filter((entry) => entry.type === "compaction").length;
	state.needsCheckpoint = true;
	state.lastCheckpoint = "";
	state.cachedMessage = undefined;
	const records = customRecords(branch).reverse();
	const saved = records.find(
		(entry) => entry.customType === HARNESS_CONTRACT_ENTRY || entry.customType === HARNESS_STATUS_CUSTOM_TYPE,
	);
	state.lastContract =
		boundedText((saved?.data as { fingerprint?: unknown } | undefined)?.fingerprint, 64) ?? "";
	const savedMode = records.find((entry) => entry.customType === ANSWER_MODE_CUSTOM_TYPE)?.data as
		| { mode?: unknown }
		| undefined;
	state.answerMode = ANSWER_MODES.includes(savedMode?.mode as AnswerMode)
		? (savedMode?.mode as AnswerMode)
		: "auto";
}

function computeContract(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	combinedPrompt: string,
	skills: readonly string[],
): HarnessContractFingerprint {
	const empty = { version: 1 as const, provider: "", model: "", tools: [], capabilities: [], skills: [] };
	const contract: HarnessContractFingerprint = {
		version: 1,
		provider: ctx.model?.provider ?? "unknown",
		model: ctx.model?.id ?? "unknown",
		system: contractFingerprint({ ...empty, system: combinedPrompt }),
		tools: (pi.getAllTools?.() ?? [])
			.map(
				(tool) =>
					`${tool.name}:${contractFingerprint({ ...empty, system: JSON.stringify({ description: tool.description, parameters: tool.parameters, exposure: tool.exposure }) })}`,
			)
			.sort(),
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
	const prompt = boundedText(userPrompt);
	if (prompt && prompt !== state.objective) {
		state.objective = prompt;
		state.needsCheckpoint = true;
	}
	const posture = options.getPosture?.(ctx) ?? DEFAULT_POSTURE;
	const skills = options.getSkills?.(ctx) ?? [];
	const family =
		options.familyPrompt === false ? null : resolveHarnessModelFamily(ctx.model?.provider, ctx.model?.id);
	const layer = renderHarnessPromptLayer(
		family,
		posture,
		undefined,
		skills,
		resolveAnswerMode(userPrompt ?? state.objective, state.answerMode),
	);
	const useSections = Boolean(event.systemPromptOptions?.sections);
	if (useSections && event.systemPromptOptions)
		event.systemPromptOptions.sections[HARNESS_PROMPT_SECTION] = layer;
	const combinedPrompt = [event.systemPrompt, layer].filter(Boolean).join("\n\n");
	const contract = computeContract(pi, ctx, combinedPrompt, skills);
	if (contract.fingerprint !== state.lastContract) {
		state.lastContract = contract.fingerprint;
		pi.appendEntry(HARNESS_CONTRACT_ENTRY, contract);
	}
	if (family) pi.appendEntry(HARNESS_UNIT_ENTRY, { unit: "familyPrompt", action: "inject", family });
	return useSections ? undefined : { systemPrompt: combinedPrompt };
}

function handlePromptContext(
	pi: ExtensionAPI,
	state: PromptState,
	messages: readonly Record<string, unknown>[],
	ctx: ExtensionContext,
) {
	const checkpoint = checkpointFromBranch(state.objective, state.epoch, ctx.sessionManager.getBranch());
	const fingerprint = checkpointFingerprint(checkpoint);
	if (!state.needsCheckpoint && fingerprint === state.lastCheckpoint && state.cachedMessage) {
		return messages.some(
			(message) =>
				message.role === "custom" &&
				message.customType === HARNESS_CHECKPOINT_CUSTOM_TYPE &&
				(message.details as { fingerprint?: string } | undefined)?.fingerprint === fingerprint,
		)
			? undefined
			: { messages: [...messages, state.cachedMessage] };
	}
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
	pi.appendEntry(HARNESS_UNIT_ENTRY, { unit: "context", action: "checkpoint" });
	return { messages: [...messages, message] };
}

/**
 * Registers the harness prompt layer, `/answer-mode`, contract fingerprinting,
 * and rolling context checkpoint projection.
 */
export function registerPromptExtension(pi: ExtensionAPI, options: PromptExtensionOptions = {}): void {
	const state: PromptState = {
		objective: "",
		epoch: 0,
		needsCheckpoint: true,
		lastCheckpoint: "",
		lastContract: "",
		activeSessionId: "",
		shutDown: false,
		answerMode: "auto",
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
