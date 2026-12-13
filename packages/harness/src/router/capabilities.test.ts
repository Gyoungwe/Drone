import { expect, it } from "vitest";
import { tracker } from "./capabilities.ts";

it("projects only capability metadata and counts repeated calls across one turn", () => {
	const records: unknown[] = [];
	const events = tracker((value) => records.push(value));
	const server = {
		kind: "mcp",
		name: "papers",
		origin: "/private/run",
		tools: ["mcp__papers__lookup"],
	} as const;
	events.start("call-1", "mcp__papers__lookup", [server]);
	events.end("call-1", false);
	events.start("call-2", "mcp__papers__lookup", [server]);
	events.end("call-2", true);
	expect(records).toHaveLength(4);
	expect(records[3]).toEqual({
		v: 1,
		turnId: expect.any(String),
		kind: "mcp",
		name: "lookup",
		source: "papers",
		count: 2,
		status: "error",
	});
	expect(JSON.stringify(records)).not.toContain("/private");
	expect(() => tracker(() => undefined).end("missing", false)).not.toThrow();
});
