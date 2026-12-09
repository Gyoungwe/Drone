import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
	prompt: vi.fn(),
	dispatchSubagents: vi.fn(),
	getProjectTrust: vi.fn(),
	reviewProjectTrust: vi.fn(),
	clearQueue: vi.fn(),
	abort: vi.fn(),
	queueAction: vi.fn(),
}));
vi.mock("../../api", () => ({ getPi: () => pi }));
vi.mock("../../i18n", () => ({
	translate: (_language: string, key: string) => key,
	useI18nStore: { getState: () => ({ language: "zh" }) },
	useT: () => (key: string) => key,
}));

import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useComposerSend } from "./use-composer-send";

const setters = {
	setText: vi.fn(),
	setImages: vi.fn(),
	setAttachments: vi.fn(),
	setQuotes: vi.fn(),
	setSlashCommand: vi.fn(),
	setSubagent: vi.fn(),
};

function ComposerProbe({
	args,
	onReady,
}: {
	args: Parameters<typeof useComposerSend>[0];
	onReady: (send: ReturnType<typeof useComposerSend>) => void;
}) {
	onReady(useComposerSend(args));
	return null;
}

function makeSender(text: string, overrides: Partial<Parameters<typeof useComposerSend>[0]> = {}) {
	let send!: ReturnType<typeof useComposerSend>;
	renderToString(
		createElement(ComposerProbe, {
			args: {
				activeSessionId: "s1",
				text,
				images: [],
				attachments: [],
				quotes: [],
				slashCommand: null,
				subagent: null,
				followUpQueue: [],
				compacting: false,
				imagesSupported: true,
				...setters,
				...overrides,
			},
			onReady: (value) => {
				send = value;
			},
		}),
	);
	return send;
}

describe("T902 optimistic user message lifecycle", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		pi.getProjectTrust.mockResolvedValue({ trusted: true, decision: "trusted" });
		useSessionsStore.setState({
			cwd: "/proj",
			activeSessionId: "s1",
			sessions: [
				{ sessionId: "s1", cwd: "/proj", name: "Test", active: true, messageCount: 0, createdAt: 0 },
			],
		});
		useTranscriptStore.setState({ bySession: {} });
	});

	it("appends optimistic user message + marks agentActive before prompt resolves, then deduplicates on real message_start", async () => {
		let resolvePrompt!: (v: unknown) => void;
		pi.prompt.mockImplementation(
			(_sid: string, _text: string, _imgs: unknown, ids: { messageId: string; assistantMessageId: string }) =>
				new Promise((resolve) => {
					resolvePrompt = () => resolve({ ok: true, ...ids });
				}),
		);

		const send = makeSender("你好");
		const pending = send.handleSend();
		// Allow trust check microtask to settle before prompt resolves
		await new Promise((resolve) => setTimeout(resolve, 0));

		const during = useTranscriptStore.getState().bySession.s1;
		expect(during?.agentActive).toBe(true);
		expect(during?.messages).toHaveLength(1);
		expect(during?.messages[0]).toMatchObject({ kind: "user", text: "你好" });

		// Backend emits real agent_start + message_start(user): must replace optimistic bubble without duplicating
		useTranscriptStore.getState().applyEvent("s1", { type: "agent_start" });
		useTranscriptStore.getState().applyEvent("s1", {
			type: "message_start",
			message: { role: "user", content: "你好", timestamp: 12345 },
		});

		const afterEvent = useTranscriptStore.getState().bySession.s1;
		expect(afterEvent?.messages).toHaveLength(1);
		expect(afterEvent?.messages[0]).toMatchObject({ kind: "user", text: "你好", timestamp: 12345 });
		expect(afterEvent?.messages[0]?.id.startsWith("opt-user-")).toBe(false);

		resolvePrompt(undefined);
		await pending;
	});

	it("rolls back optimistic user message, resets agentActive, and restores draft when prompt rejects", async () => {
		pi.prompt.mockRejectedValue(new Error("network down"));

		const send = makeSender("帮我分析这个数据集");
		await send.handleSend();

		const after = useTranscriptStore.getState().bySession.s1;
		expect(after?.messages).toHaveLength(0);
		expect(after?.agentActive).toBe(false);
		expect(setters.setText).toHaveBeenLastCalledWith("帮我分析这个数据集");
	});
});
