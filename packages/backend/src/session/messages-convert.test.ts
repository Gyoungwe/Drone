import { messagesToUIMessages } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { toSessionMessages } from "./messages";

describe("messages-convert — A1 error preservation", () => {
	it("preserves stopReason and errorMessage on trailing split message when text precedes tool calls", () => {
		const out = toSessionMessages([
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Checking repository files..." },
					{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "README.md" } },
				],
				stopReason: "error",
				errorMessage: "429: rate limit exceeded",
				timestamp: 1000,
			},
		]);

		expect(out).toHaveLength(2);
		expect(out[0]).toMatchObject({ role: "assistant", text: "Checking repository files...", tools: [] });
		expect((out[0] as { stopReason?: string }).stopReason).toBeUndefined();
		expect(out[1]).toMatchObject({
			role: "assistant",
			text: "",
			tools: [{ id: "tc-1", name: "read" }],
			stopReason: "error",
			errorMessage: "429: rate limit exceeded",
		});

		const ui = messagesToUIMessages(out);
		expect(ui.some((m) => m.kind === "error" && m.error.detail?.includes("429: rate limit exceeded"))).toBe(
			true,
		);
	});

	it("preserves stopReason and errorMessage on trailing part when progress steps split timeline", () => {
		const out = toSessionMessages([
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "st-1", name: "set_status", arguments: { text: "Scanning" } },
					{ type: "text", text: "Partial summary" },
					{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "ls" } },
				],
				stopReason: "error",
				errorMessage: "503: upstream unavailable",
				timestamp: 2000,
			},
			{
				role: "toolResult",
				toolCallId: "st-1",
				toolName: "set_status",
				content: [{ type: "text", text: "ok" }],
				details: { kind: "progress", text: "Scanning" },
				timestamp: 2001,
			},
		]);

		const assistants = out.filter((m) => m.role === "assistant");
		expect(assistants.length).toBeGreaterThanOrEqual(2);
		expect(assistants.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: "503: upstream unavailable",
		});
	});
});

describe("messages-convert — A2 whitespace handling", () => {
	it("does not split tool group when leading text block is pure whitespace", () => {
		for (const ws of ["\n\n", "   ", "\t\n  "]) {
			const out = toSessionMessages([
				{
					role: "assistant",
					content: [
						{ type: "text", text: ws },
						{ type: "toolCall", id: "tc-ws", name: "read", arguments: { path: "a.ts" } },
					],
					timestamp: 3000,
				},
			]);
			expect(out).toHaveLength(1);
			expect(out[0]).toMatchObject({ role: "assistant", text: "", tools: [{ id: "tc-ws", name: "read" }] });
		}
	});

	it("preserves original indentation and newlines in visible text", () => {
		const indented = "  line 1\n    line 2\n";
		const out = toSessionMessages([
			{
				role: "assistant",
				content: [
					{ type: "text", text: indented },
					{ type: "toolCall", id: "tc-ind", name: "read", arguments: { path: "b.ts" } },
				],
				timestamp: 4000,
			},
		]);
		expect(out).toHaveLength(2);
		expect(out[0]).toMatchObject({ role: "assistant", text: indented, tools: [] });
		expect(out[1]).toMatchObject({ role: "assistant", text: "", tools: [{ id: "tc-ind", name: "read" }] });
	});
});
