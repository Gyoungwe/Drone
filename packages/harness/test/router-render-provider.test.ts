import { DOMAINS } from "@gyoungwe/drone-contracts";
import { expect, it } from "vitest";
import {
	directoryDescription,
	hintText,
	renderUnlockedSelection,
	toolNameForProvider,
} from "../src/router/render.ts";

it("renders route and capability tool names for native Pi and ACP providers", () => {
	const domain = DOMAINS.find((entry) => entry.id === "single-cell-omics");
	if (!domain) throw new Error("single-cell domain is missing");
	const acpDirectory = directoryDescription([], "sample-acp");
	const nativeDirectory = directoryDescription([], "openai");
	const acpResult = renderUnlockedSelection(
		[],
		[domain],
		[{ name: "analysis_run", description: "Run a domain analysis." }],
		"sample-acp",
	);

	expect(toolNameForProvider("capability_load", "antigravity")).toBe("capability_load");
	expect(toolNameForProvider("capability_load", "sample-acp")).toBe("pi_capability_load");
	expect(acpDirectory).toContain("pi_capability_load");
	expect(acpDirectory).toContain("pi_tool_search");
	expect(nativeDirectory).toContain("capability_load");
	expect(nativeDirectory).toContain("tool_search");
	expect(hintText([domain], false, "sample-acp")).toContain("pi_capability_load");
	expect(acpResult).toContain("pi_analysis_run");
	expect(acpResult).toContain("pi_tool_search");
});
