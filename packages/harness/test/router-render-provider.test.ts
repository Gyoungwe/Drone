import { DOMAINS } from "@gyoungwe/drone-contracts";
import { expect, it } from "vitest";
import { classifyEntry } from "../src/router/classify.ts";
import { createCapabilityEntry } from "../src/router/entries.ts";
import { EXPANDED_ENTRY, expandedDomains, unlockedSkills } from "../src/router/expand.ts";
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
	const toolEntry = classifyEntry(
		createCapabilityEntry({
			kind: "tool",
			name: "analysis_run",
			description: "Run a domain analysis.",
			origin: "ext",
			scope: "user",
			declaredDomain: "single-cell-omics",
			exposure: "deferred",
			tools: ["analysis_run"],
		}),
		{},
	);
	const mcpEntry = classifyEntry(
		createCapabilityEntry({
			kind: "mcp",
			name: "biomcp",
			description: "BioMCP biomedical literature search.",
			origin: "mcp",
			scope: "user",
			declaredDomain: "single-cell-omics",
			exposure: "deferred",
			readiness: "pending",
			tools: [],
		}),
		{},
	);
	const acpResult = renderUnlockedSelection([], [domain], [toolEntry, mcpEntry], "sample-acp");

	expect(toolNameForProvider("capability_load", "antigravity")).toBe("capability_load");
	expect(toolNameForProvider("capability_load", "sample-acp")).toBe("pi_capability_load");
	expect(acpDirectory).toContain("pi_capability_load");
	expect(acpDirectory).toContain("pi_tool_search");
	expect(nativeDirectory).toContain("capability_load");
	expect(nativeDirectory).toContain("tool_search");
	expect(hintText([domain], false, "sample-acp")).toContain("pi_capability_load");
	expect(acpResult).toContain("## Domain tools & MCP");
	expect(acpResult).toContain("pi_analysis_run");
	expect(acpResult).toContain("pi_tool_search");
	expect(acpResult).toContain("biomcp [mcp__biomcp] (connecting, use pi_tool_search)");
});

it("ignores legacy ExpandedRecord.activated arrays when replaying old session branches", () => {
	const legacyBranch = [
		{
			type: "custom",
			customType: EXPANDED_ENTRY,
			data: {
				v: 1,
				action: "load",
				domains: ["single-cell-omics"],
				skills: ["scanpy-clustering"],
				via: "capability_load",
				activated: ["legacy_tool_a", "legacy_tool_b"],
			},
		},
		{
			type: "custom",
			customType: EXPANDED_ENTRY,
			data: {
				v: 1,
				action: "unload",
				domains: [],
				skills: ["scanpy-clustering"],
				via: "capability_load",
				activated: [],
			},
		},
	];
	expect([...expandedDomains(legacyBranch)]).toEqual(["single-cell-omics"]);
	expect([...unlockedSkills(legacyBranch)]).toEqual([]);
});
