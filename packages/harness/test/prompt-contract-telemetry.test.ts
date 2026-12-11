import { expect, it } from "vitest";
import { computeContract } from "../src/prompt/extension.ts";

const context = { model: { provider: "acp", id: "model-a" } };
const tools = [
	{ name: "read", description: "Read a file", parameters: { type: "object" } },
	{ name: "search", description: "Search files", parameters: { type: "object" } },
	{ name: "write", description: "Write a file", parameters: { type: "object" } },
];

it("records active tool names separately from the complete registered tool contract", () => {
	const contract = computeContract(
		{
			getAllTools: () => tools,
			getActiveTools: () => ["search", "read"],
			getCommands: () => [{ name: "answer-mode" }],
		},
		context,
		"system prompt",
		[],
	);
	const changed = computeContract(
		{
			getAllTools: () => tools,
			getActiveTools: () => ["read", "write"],
			getCommands: () => [{ name: "answer-mode" }],
		},
		context,
		"system prompt",
		[],
	);

	expect(contract.tools).toHaveLength(3);
	expect(contract.activeToolCount).toBe(2);
	expect(contract.activeToolsHash).toMatch(/^[0-9a-f]{16}$/);
	expect(contract.activeToolNames).toEqual(["read", "search"]);
	expect(contract.deferredToolCount).toBe(1);
	expect(changed.activeToolsHash).not.toBe(contract.activeToolsHash);
	expect(changed.fingerprint).not.toBe(contract.fingerprint);
});

it("omits active tool metadata when Pi does not expose an active tool snapshot", () => {
	const contract = computeContract(
		{ getAllTools: () => tools, getCommands: () => [] },
		context,
		"system prompt",
		[],
	);

	expect(contract.tools).toHaveLength(3);
	expect(contract).not.toHaveProperty("activeToolCount");
	expect(contract).not.toHaveProperty("activeToolsHash");
	expect(contract).not.toHaveProperty("activeToolNames");
	expect(contract).not.toHaveProperty("deferredToolCount");
});
