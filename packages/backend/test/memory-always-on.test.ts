import { expect, it } from "vitest";
import { toolCapabilities } from "../src/capabilities/runtime";
import { MEMORY_TOOL_NAMES } from "../src/memory/author";
import { globalToolManifest } from "../src/tools/manifest";

// The main session must always be able to read and write memory: the four tools are always-on
// control tools, so capability routing never switches them off (memory_note used to fall under
// a capability chosen by heuristics and stayed inactive by default).
it("keeps every memory tool always on, including memory_note", () => {
	expect([...MEMORY_TOOL_NAMES].sort()).toEqual([
		"memory_get",
		"memory_note",
		"memory_save",
		"memory_search",
	]);
	for (const name of MEMORY_TOOL_NAMES) expect(toolCapabilities(name, globalToolManifest)).toEqual([]);
});
