import { describe, expect, it, vi } from "vitest";
import { createDroneRuntime } from "../runtime";
import { SessionMessageService } from "./session-messages";

function fixture() {
	const raw = [
		{
			role: "assistant",
			content: [{ type: "text", text: "unpublished draft" }],
			timestamp: 1,
			stopReason: "stop",
		},
	];
	const projectSnapshot = vi.fn((messages) =>
		messages.map((message) => ({ ...message, content: [{ type: "text", text: "legacy projection" }] })),
	);
	const runtime = createDroneRuntime();
	runtime.knowledge.publication = { projectSnapshot };
	const entry = { session: { messages: raw, sessionManager: { getBranch: () => [] } } };
	const service = new SessionMessageService({
		runtime,
		requireSession: () => entry,
		subagentPanel: { listRuns: () => [] },
	});
	return { raw, runtime, projectSnapshot, service };
}

describe("session snapshot publication owner", () => {
	it("uses a registered legacy owner", async () => {
		const f = fixture();
		expect(await f.service.getSessionMessages("session")).toMatchObject([
			{ role: "assistant", text: "legacy projection" },
		]);
		expect(f.projectSnapshot).toHaveBeenCalledExactlyOnceWith(f.raw, []);
		expect(f.raw[0].content[0].text).toBe("unpublished draft");
	});

	it("preserves ordinary messages when no legacy owner is registered", async () => {
		const f = fixture();
		delete f.runtime.knowledge.publication;
		expect(await f.service.getSessionMessages("session")).toMatchObject([
			{ role: "assistant", text: "unpublished draft" },
		]);
		expect(f.projectSnapshot).not.toHaveBeenCalled();
	});
});
