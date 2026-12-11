import { describe, expect, it } from "vitest";
import type { SessionEvent } from "../session";
import { reduceEvent } from "./reducer";
import { emptyTranscript } from "./types";

const MODEL_SELECT: Extract<SessionEvent, { type: "model_select" }> = {
	type: "model_select",
	model: { id: "gpt-4o", provider: "openai" },
	source: "set",
};

describe("live session boundary projection", () => {
	it("adds a model change divider when the user switches models", () => {
		const state = reduceEvent(emptyTranscript(), MODEL_SELECT);
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({
			kind: "system",
			sessionEvent: { type: "model_change", provider: "openai", model: "gpt-4o" },
		});
	});

	it("does not add a model change divider while restoring an existing session", () => {
		const event: Extract<SessionEvent, { type: "model_select" }> = { ...MODEL_SELECT, source: "restore" };
		expect(reduceEvent(emptyTranscript(), event).messages).toHaveLength(0);
	});
});
