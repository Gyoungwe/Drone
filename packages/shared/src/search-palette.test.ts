import { describe, expect, it } from "vitest";
import { parsePins, pinKey } from "./search-palette";

describe("search palette pins", () => {
	it("persists pins safely", () => {
		expect(parsePins(JSON.stringify([pinKey("task", "1"), "bogus", 3, pinKey("task", "1")]))).toEqual([
			"task:1",
		]);
		expect(parsePins("{oops")).toEqual([]);
		expect(parsePins(null)).toEqual([]);
	});
});
