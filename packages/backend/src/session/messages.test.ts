import { describe, expect, it } from "vitest";
import { SessionManager } from "../session-engine/sdk";
import { readSessionMessagesFromContent } from "./messages";

describe("session entry event projection", () => {
	it("projects compaction, model change and context removal into replayable neutral messages", () => {
		const content = [
			{ type: "session", version: 3, id: "session-1", timestamp: "2026-12-10T00:00:00.000Z", cwd: "/work" },
			{
				type: "message",
				id: "user-1",
				parentId: null,
				timestamp: "2026-12-10T00:00:01.000Z",
				message: { role: "user", content: "Question", timestamp: Date.parse("2026-12-10T00:00:01.000Z") },
			},
			{
				type: "compaction",
				id: "compact-1",
				parentId: "user-1",
				timestamp: "2026-12-10T00:00:02.000Z",
				summary: "Earlier context summary",
				tokensBefore: 42000,
				firstKeptEntryId: "user-1",
			},
			{
				type: "model_change",
				id: "model-1",
				parentId: "compact-1",
				timestamp: "2026-12-10T00:00:03.000Z",
				provider: "anthropic",
				modelId: "claude-opus-5",
			},
			{
				type: "context_edit",
				id: "edit-1",
				parentId: "model-1",
				timestamp: "2026-12-10T00:00:04.000Z",
				targetId: "user-1",
				replacement: null,
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n");
		const messages = readSessionMessagesFromContent(content);
		expect(messages.filter((message) => message.role === "assistant" && message.hostStatus)).toHaveLength(3);
		expect(
			messages.map((message) => (message.role === "assistant" ? message.errorMessage : undefined)),
		).toEqual([
			undefined,
			JSON.stringify({ type: "compaction", summary: "Earlier context summary", tokensBefore: 42000 }),
			JSON.stringify({ type: "model_change", provider: "anthropic", model: "claude-opus-5" }),
			JSON.stringify({ type: "context_edit", removed: true }),
		]);
	});

	it("projects a compaction appended by the Pi SessionManager", () => {
		const manager = SessionManager.inMemory("/work");
		manager.appendCompaction("Earlier context summary", null, 42000);
		const header = manager.getHeader();
		if (!header) throw new Error("SessionManager did not provide a session header");
		const content = [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n");
		const messages = readSessionMessagesFromContent(content);
		expect(messages).toMatchObject([
			{
				role: "assistant",
				hostStatus: true,
				stopReason: "session_event",
				errorMessage: JSON.stringify({
					type: "compaction",
					summary: "Earlier context summary",
					tokensBefore: 42000,
				}),
			},
		]);
	});
});
