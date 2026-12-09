import type { Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { prepareAntigravityContext, resetAntigravityContextState } from "./antigravity-acp-context";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const assistantReply = (text: string, timestamp: number): Message => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "antigravity-acp",
	provider: "antigravity-acp",
	model: "gemini-2.5-pro",
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: ZERO_COST },
	stopReason: "stop",
	timestamp,
});

const userMsg = (text: string, timestamp: number): Message => ({
	role: "user",
	content: text,
	timestamp,
});

const textOf = (msg: Message | undefined): string => {
	if (msg?.role !== "user") return "";
	return typeof msg.content === "string"
		? msg.content
		: msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
};

afterEach(() => {
	resetAntigravityContextState();
});

describe("prepareAntigravityContext non-additive systemPrompt updates and retry stability", () => {
	it("sends full replacement instructions when an earlier instruction block is removed or rewritten", () => {
		const u1 = userMsg("Turn 1", 1);
		const a1 = assistantReply("Answer 1", 2);
		const u2 = userMsg("Turn 2", 3);
		const a2 = assistantReply("Answer 2", 4);
		const u3 = userMsg("Turn 3", 5);

		prepareAntigravityContext(
			{ systemPrompt: "Rule A\n\nRule B (forbid X)", messages: [u1] },
			"sess-replace",
		);

		// Replace Rule B with Rule C (non-additive edit)
		const p2 = prepareAntigravityContext(
			{ systemPrompt: "Rule A\n\nRule C (allow Y)", messages: [u1, a1, u2] },
			"sess-replace",
		);
		const t2 = textOf(p2.messages[2]);
		expect(t2).toContain("replace previous instructions");
		expect(t2).toContain("Rule A");
		expect(t2).toContain("Rule C (allow Y)");
		expect(t2).not.toContain("Rule B (forbid X)");

		// Shorten systemPrompt by removing Rule C
		const p3 = prepareAntigravityContext(
			{ systemPrompt: "Rule A", messages: [u1, a1, u2, a2, u3] },
			"sess-replace",
		);
		expect(p3.messages.slice(0, 3)).toEqual(p2.messages);
		const t3 = textOf(p3.messages[4]);
		expect(t3).toContain("replace previous instructions");
		expect(t3).toContain("Rule A");
		expect(t3).not.toContain("Rule C (allow Y)");
	});

	it("never double-prepends headers when retrying the last user message with changed systemPrompt and preserves Turn 3 prefix", () => {
		const u1 = userMsg("Turn 1", 1);
		const a1 = assistantReply("Answer 1", 2);
		const u2 = userMsg("Turn 2", 3);
		const a2 = assistantReply("Answer 2", 4);
		const u3 = userMsg("Turn 3", 5);

		prepareAntigravityContext({ systemPrompt: "Rule A", messages: [u1] }, "sess-retry");

		// Turn 2 attempt 1
		const attempt1 = prepareAntigravityContext(
			{ systemPrompt: "Rule A\n\nRule B", messages: [u1, a1, u2] },
			"sess-retry",
		);
		expect(textOf(attempt1.messages[2]).match(/# Updated Pi session instructions/g)).toHaveLength(1);

		// Idempotent re-call with identical instructions
		const attempt1Repeat = prepareAntigravityContext(
			{ systemPrompt: "Rule A\n\nRule B", messages: [u1, a1, u2] },
			"sess-retry",
		);
		expect(attempt1Repeat.messages).toEqual(attempt1.messages);

		// Turn 2 attempt 2 with updated instructions on the same raw u2
		const attempt2 = prepareAntigravityContext(
			{ systemPrompt: "Rule A\n\nRule B\n\nRule C", messages: [u1, a1, u2] },
			"sess-retry",
		);
		const t2Retry = textOf(attempt2.messages[2]);
		expect(t2Retry.match(/# Updated Pi session instructions/g)).toHaveLength(1);
		expect(t2Retry).toContain("Rule B");
		expect(t2Retry).toContain("Rule C");
		expect(t2Retry).toContain("Turn 2");

		// Turn 3 must replay the exact attempt2 prefix for messages[0..2]
		const turn3 = prepareAntigravityContext(
			{ systemPrompt: "Rule A\n\nRule B\n\nRule C", messages: [u1, a1, u2, a2, u3] },
			"sess-retry",
		);
		expect(turn3.messages.slice(0, 3)).toEqual(attempt2.messages);
		expect(turn3.messages[4]).toEqual(u3);
	});
});
