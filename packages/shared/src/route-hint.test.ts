import { expect, it } from "vitest";
import { ROUTE_HINT_CUSTOM_TYPE, routeHintDisplay } from "./route-hint";
import { buildChatRows, emptyTranscript, isAwaitingFirstOutput, reduceEvent } from "./transcript";

const hint = (
	details: unknown,
	content: unknown = "这个问题可能属于【单细胞与转录组】(single-cell)领域。",
) => ({
	role: "custom",
	customType: ROUTE_HINT_CUSTOM_TYPE,
	display: false,
	content,
	details,
	timestamp: 42,
});

it("reads the harness's hint details (rule, jev and named) into a route card", () => {
	const named = { v: 1, domains: ["single-cell"], source: "named", confidence: 1, named: ["scanpy"] };
	expect(routeHintDisplay(hint(named))).toEqual({
		id: "route-hint-42",
		timestamp: 42,
		route: {
			domains: ["single-cell"],
			source: "named",
			confidence: 1,
			named: ["scanpy"],
			text: hint(named).content,
		},
	});
	const jev = { v: 1, domains: ["literature-web"], source: "jev", confidence: 0.71, named: [] };
	expect(routeHintDisplay(hint(jev))?.route.source).toBe("jev");
});

it("ignores other messages and malformed details", () => {
	const ok = { v: 1, domains: ["single-cell"], source: "rule", confidence: 0.8, named: [] };
	expect(routeHintDisplay({ ...hint(ok), customType: "drone-turn-route" })).toBeNull();
	for (const bad of [
		{ ...ok, v: 2 },
		{ ...ok, source: "guess" },
		{ ...ok, confidence: 2 },
		{ ...ok, domains: ["Bad Id"] },
		{ ...ok, named: "scanpy" },
	])
		expect(routeHintDisplay(hint(bad))).toBeNull();
	expect(routeHintDisplay(hint({ ...ok, confidence: Number.NaN }))).toBeNull();
	expect(routeHintDisplay(hint(ok, 7))).toBeNull();
});

it("puts the hint on the transcript on message_start and deduplicates message_end", () => {
	const details = { v: 1, domains: ["single-cell-omics"], source: "jev", confidence: 0.84, named: [] };
	const msg = hint(details);
	const afterStart = reduceEvent(emptyTranscript(), { type: "message_start", message: msg } as never);
	expect(afterStart.messages).toHaveLength(1);
	expect(afterStart.messages[0]).toMatchObject({
		kind: "assistant",
		id: "route-hint-42",
		route: { domains: ["single-cell-omics"], source: "jev", confidence: 0.84 },
	});
	const afterEnd = reduceEvent(afterStart, { type: "message_end", message: msg } as never);
	expect(afterEnd.messages).toHaveLength(1);
});

it("keeps a general Jev route hint (domains: []) visible in buildChatRows and isAwaitingFirstOutput", () => {
	const details = { v: 1, domains: [], source: "jev", confidence: 0.96, named: [] };
	const msg = hint(details, "通用问答 · 无需展开专科生信工具域。");
	const state = reduceEvent(
		reduceEvent({ ...emptyTranscript(), agentActive: true }, {
			type: "message_start",
			message: msg,
		} as never),
		{ type: "message_end", message: msg } as never,
	);
	expect(isAwaitingFirstOutput(state)).toBe(false);
	const rows = buildChatRows(state, "s-jev-general");
	const routeRows = rows.filter(
		(row) => row.kind === "message" && row.message.kind === "assistant" && row.message.route,
	);
	expect(routeRows).toHaveLength(1);
	expect(routeRows[0]).toMatchObject({
		kind: "message",
		message: {
			kind: "assistant",
			route: {
				domains: [],
				source: "jev",
				confidence: 0.96,
				named: [],
				text: "通用问答 · 无需展开专科生信工具域。",
			},
		},
	});
});
