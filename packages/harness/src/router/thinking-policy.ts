export type ThinkingPolicyLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThinkingPolicyMode = "auto" | "off";

export type ThinkingPolicyReason =
	| "disabled"
	| "user_pinned"
	| "already_low_or_off"
	| "initial_user_turn"
	| "error_recovery"
	| "deep_thinking_prompt"
	| "complex_or_write_tool"
	| "routine_lookup_loop"
	| "routine_tool_continuation";

export const THINKING_POLICY_MODE_ENV = "DRONE_THINKING_POLICY";

export const PURE_LOOKUP_TOOLS: ReadonlySet<string> = new Set(["read", "ls", "find", "grep", "glob"]);

export const ROUTINE_CONTINUATION_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"ls",
	"find",
	"grep",
	"glob",
	"bash",
	"powershell",
]);

const DEEP_THINKING_PROMPT_RE =
	/\b(?:think\s+(?:deeply|hard|carefully)|deep\s+think|ultrathink|step[- ]by[- ]step\s+(?:proof|derivation)|architect(?:ure|ural)|multi[- ]file\s+(?:refactor|design|analysis)|experimental\s+design|grant\s+proposal|synthesize|systematic\s+review|hypothes[ie]s)\b|深入思考|仔细思考|架构设计|多文件(?:重构|分析|设计)|实验设计|假说推导|系统综述|深度推理/iu;

const HIGH_THINKING_LEVELS: ReadonlySet<ThinkingPolicyLevel> = new Set(["high", "xhigh", "max"]);

export interface ThinkingPolicyModelInfo {
	provider?: string;
	modelId?: string;
	api?: string;
	supportedLevels?: readonly ThinkingPolicyLevel[];
}

export interface ThinkingPolicyTurnInput {
	configuredLevel: ThinkingPolicyLevel;
	model?: ThinkingPolicyModelInfo;
	userPinned?: boolean;
	mode?: ThinkingPolicyMode;
	isInitialUserTurn: boolean;
	userPrompt?: string;
	previousTurnTools?: readonly string[];
	hasErrorRecovery?: boolean;
	consecutiveReadOnlyToolTurns?: number;
}

export interface ThinkingPolicyDecision {
	readonly effectiveLevel: ThinkingPolicyLevel;
	readonly configuredLevel: ThinkingPolicyLevel;
	readonly steppedDown: boolean;
	readonly reason: ThinkingPolicyReason;
}

export function resolveThinkingPolicyMode(
	env: Readonly<Record<string, string | undefined>> = process.env,
): ThinkingPolicyMode {
	const raw = env[THINKING_POLICY_MODE_ENV]?.trim().toLowerCase();
	if (raw === "off" || raw === "0" || raw === "false" || raw === "disabled") return "off";
	return "auto";
}

export function isDeepThinkingPrompt(prompt: string | undefined): boolean {
	return typeof prompt === "string" && prompt.trim().length > 0 && DEEP_THINKING_PROMPT_RE.test(prompt);
}

export function isPureLookupToolSet(tools: readonly string[] | undefined): boolean {
	if (!tools || tools.length === 0) return false;
	return tools.every((name) => PURE_LOOKUP_TOOLS.has(name.trim().toLowerCase()));
}

function clampToSupported(
	desired: ThinkingPolicyLevel,
	fallback: ThinkingPolicyLevel,
	configured: ThinkingPolicyLevel,
	supported?: readonly ThinkingPolicyLevel[],
): ThinkingPolicyLevel {
	if (!supported || supported.length === 0) return desired;
	if (supported.includes(desired)) return desired;
	if (supported.includes(fallback)) return fallback;
	return configured;
}

function keepConfigured(
	configuredLevel: ThinkingPolicyLevel,
	reason: ThinkingPolicyReason,
): ThinkingPolicyDecision {
	return { effectiveLevel: configuredLevel, configuredLevel, steppedDown: false, reason };
}

/**
 * Classifies a turn's effective thinking level for high-latency high-thinking models.
 * Steps down routine tool-continuation turns (`ls`/`read`/`find`/`grep`/`glob`/`bash`) to
 * `medium` (or `low` on pure consecutive lookup loops) while preserving `high` on initial
 * user reasoning, error recovery, deep-thinking prompts, write/complex tools, and user pins.
 */
export function recommendTurnThinkingLevel(input: ThinkingPolicyTurnInput): ThinkingPolicyDecision {
	const { configuredLevel } = input;
	if ((input.mode ?? "auto") === "off") return keepConfigured(configuredLevel, "disabled");
	if (input.userPinned) return keepConfigured(configuredLevel, "user_pinned");
	if (!HIGH_THINKING_LEVELS.has(configuredLevel)) {
		return keepConfigured(configuredLevel, "already_low_or_off");
	}
	if (input.isInitialUserTurn) return keepConfigured(configuredLevel, "initial_user_turn");
	if (input.hasErrorRecovery) return keepConfigured(configuredLevel, "error_recovery");
	if (isDeepThinkingPrompt(input.userPrompt)) return keepConfigured(configuredLevel, "deep_thinking_prompt");

	const tools = (input.previousTurnTools ?? [])
		.map((t) => t.trim().toLowerCase())
		.filter((t) => t.length > 0);
	if (tools.length === 0 || !tools.every((t) => ROUTINE_CONTINUATION_TOOLS.has(t))) {
		return keepConfigured(configuredLevel, "complex_or_write_tool");
	}

	const pureLookupLoop =
		tools.every((t) => PURE_LOOKUP_TOOLS.has(t)) && (input.consecutiveReadOnlyToolTurns ?? 0) >= 2;
	const desired: ThinkingPolicyLevel = pureLookupLoop ? "low" : "medium";
	const effectiveLevel = clampToSupported(desired, "medium", configuredLevel, input.model?.supportedLevels);
	const reason: ThinkingPolicyReason = pureLookupLoop ? "routine_lookup_loop" : "routine_tool_continuation";

	return {
		effectiveLevel,
		configuredLevel,
		steppedDown: effectiveLevel !== configuredLevel,
		reason,
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Patches ONLY the outgoing provider request's thinking/reasoning level field without
 * touching `system_instruction`, `tools[]`, or message history (zero prompt-prefix drift).
 */
export function applyThinkingLevelToPayload(
	payload: unknown,
	level: ThinkingPolicyLevel,
	wireLevel?: string,
): unknown {
	if (!isPlainRecord(payload)) return payload;
	const target = wireLevel && wireLevel.trim().length > 0 ? wireLevel.trim() : level;

	// Google Interactions API (google-ai-ultra / gemini-4-neon)
	if (
		isPlainRecord(payload.generation_config) &&
		typeof payload.generation_config.thinking_level === "string"
	) {
		if (payload.generation_config.thinking_level === target) return payload;
		return {
			...payload,
			generation_config: { ...payload.generation_config, thinking_level: target },
		};
	}

	// Google Generative AI / Vertex SDK (thinkingConfig.thinkingLevel)
	if (
		isPlainRecord(payload.config) &&
		isPlainRecord(payload.config.thinkingConfig) &&
		typeof payload.config.thinkingConfig.thinkingLevel === "string"
	) {
		const upper = target.toUpperCase();
		if (payload.config.thinkingConfig.thinkingLevel === upper) return payload;
		return {
			...payload,
			config: {
				...payload.config,
				thinkingConfig: { ...payload.config.thinkingConfig, thinkingLevel: upper },
			},
		};
	}

	// OpenAI Responses / Codex Responses API
	if (isPlainRecord(payload.reasoning) && typeof payload.reasoning.effort === "string") {
		if (payload.reasoning.effort === target) return payload;
		return { ...payload, reasoning: { ...payload.reasoning, effort: target } };
	}

	// OpenAI Chat Completions API
	if (typeof payload.reasoning_effort === "string") {
		if (payload.reasoning_effort === target) return payload;
		return { ...payload, reasoning_effort: target };
	}

	// Anthropic Messages API (output_config.effort)
	if (isPlainRecord(payload.output_config) && typeof payload.output_config.effort === "string") {
		if (payload.output_config.effort === target) return payload;
		return { ...payload, output_config: { ...payload.output_config, effort: target } };
	}

	return payload;
}
