import { describe, expect, it } from "vitest";
import {
	attentionTitle,
	formatDuration,
	groupRunningFirst,
	isStoppedTurn,
	newPromptIds,
	receiptMatches,
	thinkingLabel,
} from "./run-state";

describe("run state copy (P14)", () => {
	it("thinking timer ticks then freezes", () => {
		expect(thinkingLabel(0, null, 3400, true)).toBe("思考中 3s");
		expect(thinkingLabel(0, 4210, 99_000, true)).toBe("深度思考 4.2s");
		expect(thinkingLabel(0, 4210, 99_000, false)).toBe("Thought for 4.2s");
	});
	it("formats durations cleanly", () => {
		expect(formatDuration(120)).toBe("120ms");
		expect(formatDuration(4210)).toBe("4.2s");
		expect(formatDuration(83_000)).toBe("1m23s");
	});
	it("attention title and sidebar grouping", () => {
		expect(attentionTitle("Drone", 2)).toBe("(2) Drone");
		expect(attentionTitle("(2) Drone", 0)).toBe("Drone");
		expect(attentionTitle("(2) Drone", 3)).toBe("(3) Drone");
		expect(groupRunningFirst([1, 2, 3, 4], (n) => n % 2 === 0)).toEqual({ running: [2, 4], rest: [1, 3] });
	});
});

describe("P14 Optimistic / Stopped helpers", () => {
	it("newPromptIds 生成两个不同 id，回执一致才匹配", () => {
		const ids = newPromptIds();
		expect(ids.clientMessageId).toMatch(/^u-/);
		expect(ids.assistantMessageId).toMatch(/^a-/);
		expect(newPromptIds().clientMessageId).not.toBe(ids.clientMessageId);
		expect(receiptMatches({ kind: "agent", ...ids } as never, ids)).toBe(true);
		expect(receiptMatches({ clientMessageId: "x", assistantMessageId: ids.assistantMessageId }, ids)).toBe(
			false,
		);
		expect(receiptMatches({}, ids)).toBe(true);
	});
	it("isStoppedTurn 识别 aborted 与中止错误文案，不误判真实错误", () => {
		expect(isStoppedTurn("aborted", undefined)).toBe(true);
		expect(isStoppedTurn("error", "This operation was aborted")).toBe(true);
		expect(isStoppedTurn("error", "rate limited")).toBe(false);
		expect(isStoppedTurn("stop", undefined)).toBe(false);
	});
});
