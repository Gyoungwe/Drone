import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_ACP_PROVIDER_ID, wrapAntigravityProvider } from "./antigravity-acp";
import { wrapAntigravityEventStream } from "./antigravity-acp-stream";
import { trackAcpConnection } from "./antigravity-exec";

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

describe("wrapAntigravityEventStream edge cases", () => {
	it("does not intercept normal replies that mention the ⚠ symbol mid-text", async () => {
		const upstream = createAssistantMessageEventStream();
		const wrapped = wrapAntigravityEventStream(upstream);

		const text = "分析完成。注意：日志中出现 ⚠ 标记或\n⚠ error: 示例输出仅作说明。";
		const msg = baseMessage({ content: [{ type: "text", text }] });
		upstream.push({ type: "done", reason: "stop", message: msg });

		const events: AssistantMessageEvent[] = [];
		for await (const event of wrapped) events.push(event);
		const finalMsg = await wrapped.result();
		expect(events.at(-1)?.type).toBe("done");
		expect(finalMsg.stopReason).toBe("stop");
		expect(finalMsg.content).toEqual([{ type: "text", text }]);
	});

	it("forwards aborted error events and never hangs on thrown iterators or empty end()", async () => {
		const abortedUpstream = createAssistantMessageEventStream();
		const abortedWrapped = wrapAntigravityEventStream(abortedUpstream);
		const abortedMsg = baseMessage({ stopReason: "aborted", errorMessage: "Request aborted" });
		abortedUpstream.push({ type: "error", reason: "aborted", error: abortedMsg });
		const abortedFinal = await abortedWrapped.result();
		expect(abortedFinal.stopReason).toBe("aborted");

		const emptyEndUpstream = createAssistantMessageEventStream();
		const emptyEndWrapped = wrapAntigravityEventStream(emptyEndUpstream);
		emptyEndUpstream.end();
		const emptyEvents: AssistantMessageEvent[] = [];
		for await (const event of emptyEndWrapped) emptyEvents.push(event);
		const emptyFinal = await emptyEndWrapped.result();
		expect(emptyEvents.at(-1)?.type).toBe("error");
		expect(emptyFinal.stopReason).toBe("error");
		expect(emptyFinal.errorMessage).toContain("ended without completing");

		const throwingUpstream = {
			[Symbol.asyncIterator]() {
				return {
					next: () => Promise.reject(new Error("boom from upstream iterator")),
				};
			},
			result: () => new Promise<AssistantMessage>(() => undefined),
		} as unknown as ReturnType<typeof createAssistantMessageEventStream>;
		const throwingWrapped = wrapAntigravityEventStream(throwingUpstream);
		const throwFinal = await throwingWrapped.result();
		expect(throwFinal.stopReason).toBe("error");
		expect(throwFinal.errorMessage).toBe("boom from upstream iterator");
	});
});

describe("wrapAntigravityEventStream poisoned executor eviction", () => {
	it("converts failed to construct executor text into an error event and evicts poisoned ACP connections", async () => {
		const onExecutorPoisoned = vi.fn(async () => undefined);
		const upstream = createAssistantMessageEventStream();
		const wrapped = wrapAntigravityEventStream(upstream, { onExecutorPoisoned });

		const msg = baseMessage({
			content: [{ type: "text", text: "⚠ failed to construct executor: plan model not specified" }],
		});
		upstream.push({ type: "done", reason: "stop", message: msg });

		const events: AssistantMessageEvent[] = [];
		for await (const event of wrapped) events.push(event);
		const finalMsg = await wrapped.result();

		expect(events.at(-1)?.type).toBe("error");
		expect(finalMsg.stopReason).toBe("error");
		expect(finalMsg.errorMessage).toBe("failed to construct executor: plan model not specified");
		expect(onExecutorPoisoned).toHaveBeenCalledTimes(1);
	});

	it("closes tracked ACP connections via wrapAntigravityProvider when executor construction fails", async () => {
		const close = vi.fn(async () => undefined);
		trackAcpConnection({ close });
		const makePoisonedStream = () => {
			const s = createAssistantMessageEventStream();
			const msg = baseMessage({
				content: [{ type: "text", text: "⚠ failed to construct executor: plan model not specified" }],
			});
			s.push({ type: "done", reason: "stop", message: msg });
			return s;
		};
		const provider = wrapAntigravityProvider(
			{
				id: ANTIGRAVITY_ACP_PROVIDER_ID,
				stream: makePoisonedStream,
				streamSimple: makePoisonedStream,
			} as never,
			async () => ({ authMode: "none", loggedIn: false }) as never,
		);

		const res = await provider.stream({} as never, {} as never, undefined).result();
		expect(res.stopReason).toBe("error");
		expect(res.errorMessage).toBe("failed to construct executor: plan model not specified");
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("evicts poisoned ACP connections when upstream ends silently with stopReason=error and ignores prose discussion", async () => {
		const onExecutorPoisoned = vi.fn(async () => undefined);
		const silentErrUpstream = createAssistantMessageEventStream();
		const silentErrWrapped = wrapAntigravityEventStream(silentErrUpstream, { onExecutorPoisoned });
		silentErrUpstream.end(
			baseMessage({
				stopReason: "error",
				errorMessage: "failed to construct executor: plan model not specified",
			}),
		);
		const errRes = await silentErrWrapped.result();
		expect(errRes.stopReason).toBe("error");
		expect(onExecutorPoisoned).toHaveBeenCalledTimes(1);

		// Normal Q&A discussing the error string without the `⚠ failed to construct executor:` prefix must pass through.
		const proseUpstream = createAssistantMessageEventStream();
		const proseWrapped = wrapAntigravityEventStream(proseUpstream, { onExecutorPoisoned });
		const proseText =
			"报错 `failed to construct executor: plan model not specified` 通常由热连接半初始化引起，重启连接即可恢复。";
		proseUpstream.push({
			type: "done",
			reason: "stop",
			message: baseMessage({ content: [{ type: "text", text: proseText }] }),
		});
		const proseRes = await proseWrapped.result();
		expect(proseRes.stopReason).toBe("stop");
		expect(proseRes.content).toEqual([{ type: "text", text: proseText }]);
		expect(onExecutorPoisoned).toHaveBeenCalledTimes(1);
	});
});
