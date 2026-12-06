import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_ACP_PROVIDER_ID, wrapAntigravityProvider } from "./antigravity-acp";
import { wrapAntigravityEventStream } from "./antigravity-acp-stream";

function baseMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "antigravity-acp",
		provider: "antigravity-acp",
		model: "gemini-4-neon",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("wrapAntigravityEventStream", () => {
	it("converts stopReason=stop executor error text into a standard error event", async () => {
		const upstream = createAssistantMessageEventStream();
		const wrapped = wrapAntigravityEventStream(upstream);

		const errorText = "\n⚠ agent executor error: generating and executing: Error 400, API key not valid.";
		const msg = baseMessage({ content: [{ type: "text", text: errorText }] });
		upstream.push({ type: "start", partial: baseMessage() });
		upstream.push({ type: "text_start", contentIndex: 0, partial: msg });
		upstream.push({ type: "text_delta", contentIndex: 0, delta: errorText, partial: msg });
		upstream.push({ type: "text_end", contentIndex: 0, content: errorText, partial: msg });
		upstream.push({ type: "done", reason: "stop", message: msg });

		const events: AssistantMessageEvent[] = [];
		for await (const event of wrapped) events.push(event);
		const finalMsg = await wrapped.result();

		const terminal = events.at(-1);
		expect(terminal?.type).toBe("error");
		expect(finalMsg.stopReason).toBe("error");
		expect(finalMsg.errorMessage).toBe("generating and executing: Error 400, API key not valid.");
		expect(finalMsg.content).toEqual([]);
	});

	it("passes through normal replies unchanged", async () => {
		const upstream = createAssistantMessageEventStream();
		const wrapped = wrapAntigravityEventStream(upstream);

		const msg = baseMessage({ content: [{ type: "text", text: "PONG" }] });
		upstream.push({ type: "start", partial: baseMessage() });
		upstream.push({ type: "done", reason: "stop", message: msg });

		const events: AssistantMessageEvent[] = [];
		for await (const event of wrapped) events.push(event);
		const finalMsg = await wrapped.result();

		expect(events.at(-1)?.type).toBe("done");
		expect(finalMsg.stopReason).toBe("stop");
		expect(finalMsg.content).toEqual([{ type: "text", text: "PONG" }]);
	});

	it("wraps both stream and streamSimple on the provider", async () => {
		const makeErrorStream = () => {
			const s = createAssistantMessageEventStream();
			const msg = baseMessage({
				content: [{ type: "text", text: "⚠ agent executor error: quota exceeded" }],
			});
			s.push({ type: "done", reason: "stop", message: msg });
			return s;
		};
		const provider = wrapAntigravityProvider(
			{
				id: ANTIGRAVITY_ACP_PROVIDER_ID,
				stream: makeErrorStream,
				streamSimple: makeErrorStream,
			} as never,
			async () => ({ authMode: "none", loggedIn: false }) as never,
		);

		const r1 = await provider.stream({} as never, {} as never, undefined).result();
		const r2 = await provider.streamSimple({} as never, {} as never, undefined).result();
		expect(r1.stopReason).toBe("error");
		expect(r1.errorMessage).toBe("quota exceeded");
		expect(r2.stopReason).toBe("error");
		expect(r2.errorMessage).toBe("quota exceeded");
	});
});
