import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	HARNESS_GUARD_CUSTOM_TYPE,
	HARNESS_REDIRECT_CUSTOM_TYPE,
	registerGuardExtension,
} from "../src/guards/index.ts";
import {
	ANSWER_MODE_CUSTOM_TYPE,
	ANSWER_MODE_DELTA_CUSTOM_TYPE,
	HARNESS_CHECKPOINT_CUSTOM_TYPE,
	HARNESS_CHECKPOINT_ENTRY,
	HARNESS_CONTRACT_ENTRY,
	HARNESS_PROMPT_SECTION,
	HARNESS_UNIT_ENTRY,
	registerPromptExtension,
} from "../src/prompt/index.ts";
import { registerTurnContext, TURN_CONTEXT_CUSTOM_TYPE, TURN_META_ENTRY } from "../src/turn-context/index.ts";

function makeMockPi() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, fn);
			return () => undefined;
		},
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, def);
		},
		appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		getAllTools: () => [],
		getCommands: () => [],
		getThinkingLevel: () => "medium",
	} as unknown as ExtensionAPI;
	return { pi, handlers, commands, appended };
}

function makePromptCtx(notify = vi.fn()) {
	return {
		model: { provider: "anthropic", id: "claude-sonnet" },
		sessionManager: { getSessionId: () => "s-prompt", getBranch: () => [] as unknown[] },
		ui: { notify },
	};
}

function makeActiveTaskCtx(baseCtx: ReturnType<typeof makePromptCtx>) {
	return {
		...baseCtx,
		sessionManager: {
			getSessionId: () => "s-prompt",
			getBranch: () => [
				{
					type: "custom_message",
					id: "m-task",
					customType: "drone-task-status",
					content: "task running",
					details: {
						taskView: {
							version: 2,
							revision: 1,
							activeTaskId: "t1",
							limits: { totalCalls: 10 },
							tasks: [
								{
									id: "t1",
									goal: "Run DESeq2 analysis",
									state: "running",
									budget: { calls: 1 },
									milestones: [
										{
											title: "Export DE table",
											state: "pending",
											acceptance: { path: "out/de.csv" },
										},
									],
									operations: [],
									actions: [],
								},
							],
						},
					},
				},
			],
		},
	};
}

describe("prompt extension (sections injection, /answer-mode, appendEntry)", () => {
	it("injects into systemPromptOptions.sections without replacing systemPrompt, and supports /answer-mode", async () => {
		const { pi, handlers, commands, appended } = makeMockPi();
		registerPromptExtension(pi);
		const ctx = makePromptCtx();
		handlers.get("session_start")?.({}, ctx);

		// Switch answer-mode to academic
		await commands.get("answer-mode")?.handler("academic", ctx);
		expect(appended).toContainEqual({ type: ANSWER_MODE_CUSTOM_TYPE, data: { mode: "academic" } });

		// before_agent_start keeps systemPromptOptions.sections["drone-harness"] cache-stable
		const sections: Record<string, string> = {};
		const result = handlers.get("before_agent_start")?.(
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "hello",
				systemPrompt: "BASE",
				systemPromptOptions: { sections },
			},
			ctx,
		);
		expect(result).toBeUndefined();
		expect(sections[HARNESS_PROMPT_SECTION]).toContain("Research harness contract:");
		expect(sections[HARNESS_PROMPT_SECTION]).not.toContain("Answer mode: academic");
		expect(sections[HARNESS_PROMPT_SECTION]).not.toContain("Scientific contract:");
		expect(sections[HARNESS_PROMPT_SECTION]).not.toContain("Response contract:");
		expect(sections[HARNESS_PROMPT_SECTION]).not.toContain("Harness posture:");
		expect(appended.some((e) => e.type === HARNESS_CONTRACT_ENTRY)).toBe(true);
		expect(appended.some((e) => e.type === HARNESS_UNIT_ENTRY)).toBe(false);

		// Answer mode is delivered as a lightweight turn delta via context hook without mutating system prefix
		const contextResult = handlers.get("context")?.({ messages: [] }, ctx) as {
			messages: Array<{ customType?: string; content?: string }>;
		};
		expect(contextResult.messages.at(-1)?.customType).toBe(ANSWER_MODE_DELTA_CUSTOM_TYPE);
		expect(contextResult.messages.at(-1)?.content).toContain("Answer mode: academic");
	});

	it("skips empty checkpoint skeleton on ordinary Q&A and injects it when branch findings exist", () => {
		const { pi, handlers, appended } = makeMockPi();
		registerPromptExtension(pi);
		const ctx = makePromptCtx();
		handlers.get("session_start")?.({}, ctx);

		expect(handlers.get("context")?.({ messages: [] }, ctx)).toBeUndefined();
		expect(appended.some((e) => e.type === HARNESS_CHECKPOINT_ENTRY)).toBe(false);

		const taskCtxResult = handlers.get("context")?.({ messages: [] }, makeActiveTaskCtx(ctx)) as {
			messages: Array<{ customType?: string; content?: string }>;
		};
		expect(taskCtxResult.messages.at(-1)?.customType).toBe(HARNESS_CHECKPOINT_CUSTOM_TYPE);
		expect(taskCtxResult.messages.at(-1)?.content).toContain("drone-task-status: task running");
		expect(appended.some((e) => e.type === HARNESS_CHECKPOINT_ENTRY)).toBe(true);
		expect(appended.some((e) => e.type === HARNESS_UNIT_ENTRY)).toBe(false);
	});
});

describe("turn-context extension", () => {
	it("appends drone-turn-meta on before_agent_start and injects turn context note on context", () => {
		const { pi, handlers, appended } = makeMockPi();
		registerTurnContext(pi, {
			now: () => new Date("2026-12-04T08:00:00Z"),
			timeZone: () => "UTC",
		});
		const ctx = {
			model: { provider: "google", id: "gemini-4", contextWindow: 100_000 },
			getContextUsage: () => ({ tokens: 20_000, contextWindow: 100_000 }),
		};
		handlers.get("before_agent_start")?.({}, ctx);
		expect(appended).toContainEqual({
			type: TURN_META_ENTRY,
			data: {
				mode: undefined,
				provider: "google",
				model: "gemini-4",
				effort: "medium",
				contextTokens: 20_000,
				contextWindow: 100_000,
			},
		});
		const res = handlers.get("context")?.({ messages: [] }, ctx) as {
			messages: Array<{ customType: string; content: string }>;
		};
		expect(res.messages[0]?.customType).toBe(TURN_CONTEXT_CUSTOM_TYPE);
		expect(res.messages[0]?.content).toContain("2026-12-04");
		expect(res.messages[0]?.content).toContain("~80000 of 100000");
	});
});

describe("guards extension", () => {
	it("redirects after 3 identical failures and blocks after a second 3-failure streak", () => {
		const { pi, handlers, appended } = makeMockPi();
		registerGuardExtension(pi);
		const ctx = {
			sessionManager: { getSessionId: () => "s-guard", getBranch: () => [] },
		};
		handlers.get("session_start")?.({}, ctx);
		const fail = () =>
			handlers.get("tool_result")?.(
				{
					toolName: "bash",
					input: { command: "false" },
					content: [{ type: "text", text: "exit 1" }],
					isError: true,
				},
				ctx,
			);

		fail();
		fail();
		fail();
		expect(appended.some((e) => e.type === HARNESS_GUARD_CUSTOM_TYPE)).toBe(true);
		const redirect = handlers.get("context")?.({ messages: [] }, ctx) as {
			messages: Array<{ customType: string }>;
		};
		expect(redirect.messages[0]?.customType).toBe(HARNESS_REDIRECT_CUSTOM_TYPE);
		const latestPersisted = [...appended].reverse().find((entry) => entry.type === HARNESS_GUARD_CUSTOM_TYPE)
			?.data as { pending?: boolean } | undefined;
		expect(latestPersisted?.pending).toBe(false);

		fail();
		fail();
		fail();
		const blocked = handlers.get("tool_call")?.({ toolName: "bash" }, ctx) as {
			block: boolean;
			terminate: boolean;
		};
		expect(blocked).toMatchObject({ block: true, terminate: true });
	});
});
