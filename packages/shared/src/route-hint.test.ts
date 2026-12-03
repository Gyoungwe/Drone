import { expect, it } from "vitest";
import { ROUTE_HINT_CUSTOM_TYPE, routeHintDisplay } from "./route-hint";
import { emptyTranscript, reduceEvent } from "./transcript";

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
	expect(routeHintDisplay(hint(ok, 7))).toBeNull();
});

it("puts the hint on the transcript as a route row", () => {
	const details = { v: 1, domains: ["single-cell"], source: "rule", confidence: 0.8, named: [] };
	const state = reduceEvent(emptyTranscript(), { type: "message_end", message: hint(details) } as never);
	expect(state.messages.at(-1)).toMatchObject({
		kind: "assistant",
		id: "route-hint-42",
		route: { domains: ["single-cell"] },
	});
});
