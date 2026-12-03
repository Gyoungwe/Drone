import { describe, expect, it } from "vitest";
import { excludedBuiltinTools } from "../src/session-engine/builtin-tools";

describe("powershell exposure", () => {
	it("drops the powershell tool on darwin and linux, including WSL", () => {
		expect(excludedBuiltinTools("darwin")).toEqual(["powershell"]);
		expect(excludedBuiltinTools("linux")).toEqual(["powershell"]);
		expect(excludedBuiltinTools("win32")).toEqual([]);
		expect(excludedBuiltinTools()).toEqual(process.platform === "win32" ? [] : ["powershell"]);
	});
});
