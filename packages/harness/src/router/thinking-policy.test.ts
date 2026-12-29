import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	applyThinkingLevelToPayload,
	recommendTurnThinkingLevel,
	resolveThinkingPolicyMode,
	THINKING_POLICY_MODE_ENV,
	type ThinkingPolicyDecision,
} from "./thinking-policy.ts";
import { registerThinkingAndModelGuidance } from "./thinking-policy-hook.ts";

const GEMINI_NEON = {
	provider: "google-ai-ultra",
	modelId: "gemini-4-neon",
	api: "google-interactions",
	supportedLevels: ["low", "medium", "high", "xhigh"] as const,
};

describe("P1-1: routine tool-turn thinking step-down", () => {
	it("steps down routine tool-continuation turns to medium and pure consecutive lookup loops to low", () => {
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				isInitialUserTurn: false,
				userPrompt: "check the sequencing output files",
				previousTurnTools: ["bash"],
				consecutiveReadOnlyToolTurns: 0,
			}),
		).toMatchObject({ effectiveLevel: "medium", steppedDown: true, reason: "routine_tool_continuation" });
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				isInitialUserTurn: false,
				previousTurnTools: ["ls", "read"],
				consecutiveReadOnlyToolTurns: 1,
			}),
		).toMatchObject({ effectiveLevel: "medium", steppedDown: true, reason: "routine_tool_continuation" });
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				isInitialUserTurn: false,
				previousTurnTools: ["grep", "read", "ls"],
				consecutiveReadOnlyToolTurns: 2,
			}),
		).toMatchObject({ effectiveLevel: "low", steppedDown: true, reason: "routine_lookup_loop" });
	});

	it("respects mode=off, env toggle, and supportedLevels clamping", () => {
		expect(resolveThinkingPolicyMode({ [THINKING_POLICY_MODE_ENV]: "off" })).toBe("off");
		expect(resolveThinkingPolicyMode({ [THINKING_POLICY_MODE_ENV]: "auto" })).toBe("auto");
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				mode: "off",
				isInitialUserTurn: false,
				previousTurnTools: ["ls"],
				consecutiveReadOnlyToolTurns: 4,
			}),
		).toMatchObject({ effectiveLevel: "high", steppedDown: false, reason: "disabled" });
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: { provider: "custom", modelId: "m1", supportedLevels: ["medium", "high"] },
				isInitialUserTurn: false,
				previousTurnTools: ["ls"],
				consecutiveReadOnlyToolTurns: 3,
			}),
		).toMatchObject({ effectiveLevel: "medium", steppedDown: true });
	});
});

describe("P1-1: preserving high thinking on complex/error turns", () => {
	it("preserves high on initial user turns, error recovery, and deep-thinking prompts", () => {
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				isInitialUserTurn: true,
				previousTurnTools: ["ls"],
			}),
		).toMatchObject({ effectiveLevel: "high", steppedDown: false, reason: "initial_user_turn" });
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				isInitialUserTurn: false,
				previousTurnTools: ["bash"],
				hasErrorRecovery: true,
			}),
		).toMatchObject({ effectiveLevel: "high", steppedDown: false, reason: "error_recovery" });
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				isInitialUserTurn: false,
				userPrompt: "Please do a deep think on the multi-file architecture refactor",
				previousTurnTools: ["read"],
				consecutiveReadOnlyToolTurns: 3,
			}),
		).toMatchObject({ effectiveLevel: "high", steppedDown: false, reason: "deep_thinking_prompt" });
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				isInitialUserTurn: false,
				userPrompt: "请仔细思考并完成多文件重构的架构设计",
				previousTurnTools: ["read"],
				consecutiveReadOnlyToolTurns: 3,
			}),
		).toMatchObject({ effectiveLevel: "high", steppedDown: false, reason: "deep_thinking_prompt" });
	});
});

describe("P1-1: preserving user pins and write tools", () => {
	it("preserves high on write/complex tools, explicit user pins, and already-low levels", () => {
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				isInitialUserTurn: false,
				previousTurnTools: ["read", "edit"],
			}),
		).toMatchObject({ effectiveLevel: "high", steppedDown: false, reason: "complex_or_write_tool" });
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "high",
				model: GEMINI_NEON,
				userPinned: true,
				isInitialUserTurn: false,
				previousTurnTools: ["ls"],
				consecutiveReadOnlyToolTurns: 5,
			}),
		).toMatchObject({ effectiveLevel: "high", steppedDown: false, reason: "user_pinned" });
		expect(
			recommendTurnThinkingLevel({
				configuredLevel: "minimal",
				model: GEMINI_NEON,
				isInitialUserTurn: false,
				previousTurnTools: ["ls"],
			}),
		).toMatchObject({ effectiveLevel: "minimal", steppedDown: false, reason: "already_low_or_off" });
	});
});

describe("P1-1: applyThinkingLevelToPayload", () => {
	it("patches thinking fields across providers without mutating system_instruction, tools, or input", () => {
		const original = {
			model: "gemini-4-neon",
			store: false,
			system_instruction: "FROZEN_SYSTEM_PREFIX",
			tools: [{ type: "function", name: "read" }],
			generation_config: { thinking_level: "high", thinking_summaries: "auto" },
			input: [{ type: "user_input", content: "hello" }],
		};
		const patched = applyThinkingLevelToPayload(original, "low") as typeof original;
		expect(patched.generation_config.thinking_level).toBe("low");
		expect(patched.system_instruction).toBe(original.system_instruction);
		expect(patched.tools).toBe(original.tools);
		expect(patched.input).toBe(original.input);
		expect(original.generation_config.thinking_level).toBe("high");
		expect(
			applyThinkingLevelToPayload({ config: { thinkingConfig: { thinkingLevel: "HIGH" } } }, "medium"),
		).toEqual({ config: { thinkingConfig: { thinkingLevel: "MEDIUM" } } });
		expect(applyThinkingLevelToPayload({ reasoning: { effort: "high" } }, "low")).toEqual({
			reasoning: { effort: "low" },
		});
		expect(applyThinkingLevelToPayload({ reasoning_effort: "high" }, "medium")).toEqual({
			reasoning_effort: "medium",
		});
		expect(applyThinkingLevelToPayload({ output_config: { effort: "high" } }, "medium")).toEqual({
			output_config: { effort: "medium" },
		});
	});
});

function createHookHarness() {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const decisions: ThinkingPolicyDecision[] = [];
	const pi = {
		events: createEventBus(),
		on: (event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(event, fn);
			return () => undefined;
		},
		appendEntry: () => undefined,
		getThinkingLevel: () => "high",
	} as unknown as ExtensionAPI;
	const ctx = {
		model: {
			provider: "google-ai-ultra",
			id: "gemini-4-neon",
			api: "google-interactions",
			contextWindow: 1_048_576,
			thinkingLevelMap: {
				off: null,
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: "xhigh",
			},
		},
	} as unknown as ExtensionContext;
	registerThinkingAndModelGuidance(pi, { onThinkingDecision: (d) => decisions.push(d) });
	handlers.get("session_start")?.({}, ctx);
	handlers.get("before_agent_start")?.(
		{ type: "before_agent_start", messageType: "user", prompt: "inspect logs" },
		ctx,
	);
	return { handlers, decisions, ctx };
}

describe("P1-1: Pi before_provider_request hook wiring", () => {
	it("steps down routine tool turns and respects error recovery and explicit user pins", () => {
		const { handlers, decisions, ctx } = createHookHarness();
		const payload = {
			model: "gemini-4-neon",
			system_instruction: "PREFIX_V1",
			tools: [{ name: "ls" }],
			generation_config: { thinking_level: "high" },
		};
		const req = () =>
			handlers.get("before_provider_request")?.({ type: "before_provider_request", payload }, ctx) as
				| typeof payload
				| undefined;

		expect(req()).toBeUndefined();
		handlers.get("turn_end")?.(
			{ toolResults: [{ toolName: "ls", isError: false }], outcome: "completed" },
			ctx,
		);
		const r2 = req();
		expect(r2?.generation_config.thinking_level).toBe("medium");
		expect(r2?.system_instruction).toBe("PREFIX_V1");

		handlers.get("turn_end")?.(
			{ toolResults: [{ toolName: "read", isError: false }], outcome: "completed" },
			ctx,
		);
		expect(req()?.generation_config.thinking_level).toBe("low");

		handlers.get("turn_end")?.(
			{ toolResults: [{ toolName: "bash", isError: true }], outcome: "completed" },
			ctx,
		);
		expect(req()).toBeUndefined();
		expect(decisions.at(-1)?.reason).toBe("error_recovery");

		handlers.get("thinking_level_select")?.(
			{ type: "thinking_level_select", level: "high", previousLevel: "medium" },
			ctx,
		);
		handlers.get("turn_end")?.(
			{ toolResults: [{ toolName: "ls", isError: false }], outcome: "completed" },
			ctx,
		);
		expect(req()).toBeUndefined();
		expect(decisions.at(-1)?.reason).toBe("user_pinned");
	});
});

describe("P1-1: model-switch order and defensive fallbacks", () => {
	it("handles Pi's real setModel event order (thinking_level_select before model_select) without false pin or swallowing user pin", () => {
		const { handlers, decisions, ctx } = createHookHarness();
		const payload = { model: "gemini-4-neon", generation_config: { thinking_level: "high" } };
		const otherCtx = {
			model: {
				provider: "anthropic",
				id: "claude-opus-4",
				api: "anthropic-messages",
				thinkingLevelMap: { low: "low", medium: "medium", high: "high" },
			},
		} as unknown as ExtensionContext;

		// Real Pi AgentSession.setModel: updates ctx.model, emits thinking_level_select, then model_select.
		handlers.get("thinking_level_select")?.(
			{ type: "thinking_level_select", level: "high", previousLevel: "medium" },
			otherCtx,
		);
		handlers.get("model_select")?.({ type: "model_select", model: otherCtx.model }, otherCtx);
		handlers.get("before_agent_start")?.(
			{ type: "before_agent_start", messageType: "user", prompt: "inspect dir" },
			otherCtx,
		);
		handlers.get("turn_end")?.(
			{ toolResults: [{ toolName: "ls", isError: false }], outcome: "completed" },
			otherCtx,
		);
		const stepped = handlers.get("before_provider_request")?.(
			{ type: "before_provider_request", payload: { output_config: { effort: "high" } } },
			otherCtx,
		) as { output_config?: { effort?: string } } | undefined;
		expect(stepped?.output_config?.effort).toBe("medium");

		// Switch back where default level doesn't change -> model_select fires alone, then user explicitly pins
		handlers.get("model_select")?.({ type: "model_select", model: ctx.model }, ctx);
		handlers.get("thinking_level_select")?.(
			{ type: "thinking_level_select", level: "high", previousLevel: "medium" },
			ctx,
		);
		handlers.get("before_agent_start")?.(
			{ type: "before_agent_start", messageType: "user", prompt: "inspect dir" },
			ctx,
		);
		handlers.get("turn_end")?.(
			{ toolResults: [{ toolName: "ls", isError: false }], outcome: "completed" },
			ctx,
		);
		expect(
			handlers.get("before_provider_request")?.({ type: "before_provider_request", payload }, ctx),
		).toBeUndefined();
		expect(decisions.at(-1)?.reason).toBe("user_pinned");
	});
});

describe("P1-1: wire level mapping and malformed payload resilience", () => {
	it("applies custom thinkingLevelMap wire values, rejects unnamed toolResults, and never throws on malformed payloads", () => {
		const { handlers, decisions } = createHookHarness();
		const mappedCtx = {
			model: {
				provider: "google-ai-ultra",
				id: "gemini-4-neon",
				api: "google-interactions",
				thinkingLevelMap: { low: "minimal", medium: "low", high: "high" },
			},
		} as unknown as ExtensionContext;

		handlers.get("turn_end")?.(
			{ toolResults: [{ toolName: "ls", isError: false }], outcome: "completed" },
			mappedCtx,
		);
		const patched = handlers.get("before_provider_request")?.(
			{ type: "before_provider_request", payload: { generation_config: { thinking_level: "high" } } },
			mappedCtx,
		) as { generation_config?: { thinking_level?: string } } | undefined;
		expect(patched?.generation_config?.thinking_level).toBe("low");

		// Mixed unnamed tool result stays conservative (high)
		handlers.get("turn_end")?.(
			{
				toolResults: [
					{ toolName: "read", isError: false },
					{ toolName: "", isError: false },
				],
				outcome: "completed",
			},
			mappedCtx,
		);
		expect(
			handlers.get("before_provider_request")?.(
				{ type: "before_provider_request", payload: { generation_config: { thinking_level: "high" } } },
				mappedCtx,
			),
		).toBeUndefined();
		expect(decisions.at(-1)?.reason).toBe("complex_or_write_tool");

		// Malformed payload/event degrades safely without throwing
		const hostilePayload = Object.defineProperty({}, "generation_config", {
			get() {
				throw new Error("boom");
			},
		});
		handlers.get("turn_end")?.(
			{ toolResults: [{ toolName: "ls", isError: false }], outcome: "completed" },
			mappedCtx,
		);
		expect(() =>
			handlers.get("before_provider_request")?.(
				{ type: "before_provider_request", payload: hostilePayload },
				mappedCtx,
			),
		).not.toThrow();
	});
});
