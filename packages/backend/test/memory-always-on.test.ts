import { expect, it } from "vitest";
import { toolCapabilities } from "../src/capabilities/runtime";
import { MEMORY_TOOL_NAMES } from "../src/memory/author";
import { globalToolManifest } from "../src/tools/manifest";

// The main session must always be able to read and write memory: memory_save is an always-on
// control tool, so capability routing never switches it off. Observation memory has no tools (T756).
it("keeps the memory tool always on", () => {
	expect([...MEMORY_TOOL_NAMES]).toEqual(["memory_save"]);
	for (const name of MEMORY_TOOL_NAMES) expect(toolCapabilities(name, globalToolManifest)).toEqual([]);
});
