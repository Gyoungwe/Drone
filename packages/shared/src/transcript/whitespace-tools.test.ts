import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../session";
import { buildChatRows, isAgentWorking } from "./chat-rows";
import { reduceEvent } from "./reducer";
import { emptyTranscript } from "./types";

const BASE_ASSISTANT = {
	role: "assistant" as const,
	content: [],
	api: "openai-responses" as const,
	provider: "openai",
	model: "gpt-test",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop" as const,
	timestamp: 1000,
};

function textDelta(contentIndex: number, delta: string): SessionEvent {
	return {
		type: "message_update",
		message: BASE_ASSISTANT,
		assistantMessageEvent: { type: "text_delta", contentIndex, delta, partial: BASE_ASSISTANT },
	};
}

describe("transcript — A2 streaming whitespace", () => {
	it("streaming pure whitespace before tool call keeps working=true and single metaGroup", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, { type: "agent_start" });
		state = reduceEvent(state, textDelta(0, "\n\n   "));
		expect(state.streaming?.textBlockIndex).toBeNull();
		expect(isAgentWorking(state)).toBe(true);

		state = reduceEvent(state, {
			type: "message_update",
			message: BASE_ASSISTANT,
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 1,
				partial: {
					...BASE_ASSISTANT,
					content: [
						{ type: "text", text: "\n\n   " },
						{ type: "toolCall", id: "tc-1", name: "read", arguments: {} },
					],
				},
			},
		});
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "read",
			args: { path: "a.ts" },
		});

		const rows = buildChatRows(state, "s1", 1000);
		expect(rows.filter((r) => r.kind === "metaGroup")).toHaveLength(1);
		expect(rows.filter((r) => r.kind === "message")).toHaveLength(0);
		expect(rows[0]).toMatchObject({ kind: "metaGroup", working: true, endImmediately: false });
	});

	it("preserves original indentation when real visible text follows leading whitespace", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, { type: "agent_start" });
		state = reduceEvent(state, textDelta(0, "  "));
		state = reduceEvent(state, textDelta(0, "code line\n"));
		expect(state.streaming?.textBlockIndex).toBe(0);
		expect(state.streaming?.text).toBe("  code line\n");
	});
});

describe("transcript — A2 finalization whitespace", () => {
	it("finalizing whitespace-only text + tool keeps single assistant meta message without blank text", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, { type: "agent_start" });
		state = reduceEvent(state, textDelta(0, "   \n"));
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc-2",
			toolName: "read",
			args: { path: "b.ts" },
		});
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc-2",
			toolName: "read",
			result: { content: [{ type: "text", text: "ok" }] },
			isError: false,
		});
		state = reduceEvent(state, {
			type: "turn_end",
			message: {
				...BASE_ASSISTANT,
				content: [
					{ type: "text", text: "   \n" },
					{ type: "toolCall", id: "tc-2", name: "read", arguments: { path: "b.ts" } },
				],
				stopReason: "toolUse",
			},
			toolResults: [],
		});

		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({
			kind: "assistant",
			text: "",
			tools: [{ id: "tc-2", name: "read" }],
		});
		const rows = buildChatRows(state, "s1", 2000);
		expect(rows.filter((r) => r.kind === "metaGroup")).toHaveLength(1);
		expect(rows.filter((r) => r.kind === "message")).toHaveLength(0);
	});
});
