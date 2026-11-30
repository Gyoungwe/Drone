import type { CoreHostPort, CoreMemoryEntry } from "@gyoungwe/plugin-api/core";
import { describe, expect, expectTypeOf, it } from "vitest";
import { memoryIndexPrompt, writeMemory } from "../project/project-memory";
import { makeMemorySaveTool } from "./memory-save";

// T661: the published pi-core host seam (plugin-api 3.0.0 core.ts) keeps its shape. `npm run typecheck`
// fails if the host functions stop fitting CoreHostPort or change their parameter lists.
describe("CoreHostPort memory functions keep their published shape", () => {
	it("fits CoreHostPort and keeps the parameter lists", () => {
		const port: Pick<CoreHostPort, "makeMemorySaveTool" | "writeMemory" | "memoryIndexPrompt"> = {
			makeMemorySaveTool,
			writeMemory,
			memoryIndexPrompt,
		};
		expectTypeOf(makeMemorySaveTool).parameters.toEqualTypeOf<[]>();
		expectTypeOf(writeMemory).parameter(0).toEqualTypeOf<string>();
		expectTypeOf<CoreMemoryEntry>().toMatchTypeOf<Parameters<typeof writeMemory>[1]>();
		expectTypeOf(writeMemory).returns.toEqualTypeOf<string>();
		expectTypeOf(memoryIndexPrompt).parameters.toEqualTypeOf<[string]>();
		expect(Object.keys(port)).toHaveLength(3);
	});
});
