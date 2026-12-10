import { expect, it } from "vitest";
import { DOMAINS } from "../src/router/domains.ts";
import {
	directoryDescription,
	hintText,
	renderUnlockedSelection,
	toolNameForProvider,
} from "../src/router/render.ts";

it("renders route and capability tool names for native Pi and ACP providers", () => {
	const domain = DOMAINS.find((entry) => entry.id === "single-cell-omics");
	if (!domain) throw new Error("single-cell domain is missing");
	const acpDirectory = directoryDescription([], "antigravity-acp");
	const nativeDirectory = directoryDescription([], "openai");
	const acpResult = renderUnlockedSelection(
		[],
		[domain],
		[{ name: "analysis_run", description: "Run a domain analysis." }],
		"antigravity-acp",
	);

	expect(toolNameForProvider("capability_load", "antigravity-acp")).toBe("pi_capability_load");
	expect(acpDirectory).toContain("pi_capability_load");
	expect(acpDirectory).toContain("pi_tool_search");
	expect(nativeDirectory).toContain("capability_load");
	expect(nativeDirectory).toContain("tool_search");
	expect(hintText([domain], false, "antigravity-acp")).toContain("pi_capability_load");
	expect(acpResult).toContain("pi_analysis_run");
	expect(acpResult).toContain("pi_tool_search");
});
