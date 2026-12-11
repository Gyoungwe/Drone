import { describe, expect, it } from "vitest";
import type { SessionMessage } from "../session";
import { messagesToUIMessages } from "./mapping";

describe("session event projection", () => {
	it("renders persisted boundary events as neutral system rows", () => {
		const messages: SessionMessage[] = [
			{
				role: "assistant",
				hostStatus: true,
				text: "",
				thinking: "",
				tools: [],
				images: [],
				timestamp: 122,
				stopReason: "session_event",
				errorMessage: JSON.stringify({ type: "compaction", summary: "Older context", tokensBefore: 42000 }),
			},
			{
				role: "assistant",
				hostStatus: true,
				text: "",
				thinking: "",
				tools: [],
				images: [],
				timestamp: 123,
				stopReason: "session_event",
				errorMessage: JSON.stringify({ type: "model_change", provider: "anthropic", model: "opus" }),
			},
			{
				role: "assistant",
				text: "",
				thinking: "",
				tools: [],
				images: [],
				timestamp: 124,
				stopReason: "aborted",
			},
		];
		expect(messagesToUIMessages(messages)).toMatchObject([
			{
				kind: "system",
				timestamp: 122,
				sessionEvent: { type: "compaction", tokensBefore: 42000, summary: "Older context" },
			},
			{
				kind: "system",
				timestamp: 123,
				sessionEvent: { type: "model_change", provider: "anthropic", model: "opus" },
			},
			{ kind: "assistant", stopped: true },
			{ kind: "system", timestamp: 124, sessionEvent: { type: "aborted" } },
		]);
	});

	it("coalesces repeated service errors into one recovered event within the replay", () => {
		const error = (timestamp: number): SessionMessage => ({
			role: "assistant",
			text: "",
			thinking: "",
			tools: [],
			images: [],
			timestamp,
			stopReason: "error",
			errorMessage: "connection timeout",
		});
		const success: SessionMessage = {
			role: "assistant",
			text: "Recovered answer",
			thinking: "",
			tools: [],
			images: [],
			timestamp: 4,
		};
		expect(messagesToUIMessages([error(1), error(2), error(3), success])).toMatchObject([
			{ kind: "system", sessionEvent: { type: "service_retry", count: 3 } },
			{ kind: "assistant", text: "Recovered answer" },
		]);
	});
});
