import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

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
	useT: () => (key: string, params?: Record<string, unknown>) =>
		params ? `${key}:${JSON.stringify(params)}` : key,
}));

import { useSessionsStore } from "../../stores/sessions";
import { useSubagentsStore } from "../../stores/subagents";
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

function composer(text = "hello", overrides: Partial<Parameters<typeof useComposerSend>[0]> = {}) {
	let send: ReturnType<typeof useComposerSend> | undefined;
	renderToString(
		createElement(ComposerProbe, {
			args: {
				activeSessionId: "s",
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
			onReady: (fn) => {
				send = fn;
			},
		}),
	);
	if (!send) throw new Error("Composer not rendered");
	return send;
}
beforeEach(() => {
	vi.clearAllMocks();
	useTranscriptStore.setState({ bySession: {} });
	useTranscriptStore.getState().resetSession("s");
	useSessionsStore.setState({ activeSessionId: "s" });
	useSubagentsStore.setState({ runsBySession: {} });
});
it("sends client-generated message ids with plain text (P14 Optimistic)", async () => {
	pi.prompt.mockResolvedValue({ kind: "agent" });
	await composer("hello").handleSend();
	expect(pi.prompt).toHaveBeenCalledWith(
		"s",
		"hello",
		[],
		expect.objectContaining({
			clientMessageId: expect.stringMatching(/^u-/),
			assistantMessageId: expect.stringMatching(/^a-/),
		}),
	);
});
it("a fast SDK run cannot be restarted by a late prompt acknowledgement", async () => {
	pi.prompt.mockImplementation(async () => {
		useTranscriptStore.getState().applyEvent("s", { type: "agent_start" });
		useTranscriptStore.getState().applyEvent("s", { type: "agent_settled", aborted: false });
		return { kind: "agent" };
	});
	await composer().handleSend();
	expect(useTranscriptStore.getState().bySession.s?.agentActive ?? false).toBe(false);
});
it("a queued-send failure cannot resurrect an already settled run", async () => {
	pi.prompt.mockImplementation(async () => {
		useTranscriptStore.getState().applyEvent("s", { type: "agent_settled", aborted: false });
		throw new Error("queue rejected");
	});
	await composer().handleSend();
	expect(useTranscriptStore.getState().bySession.s?.agentActive ?? false).toBe(false);
});
it("repeated UI-only commands never synthesize an agent run", async () => {
	pi.prompt.mockResolvedValue({ kind: "command" });
	for (let i = 0; i < 3; i++) await composer("/obsidian-review").handleSend();
	expect(pi.prompt).toHaveBeenCalledTimes(3);
	expect(useTranscriptStore.getState().bySession.s?.agentActive ?? false).toBe(false);
});
it("a setup command receipt does not clear its subsequent SDK handoff", async () => {
	pi.prompt.mockImplementation(async () => {
		useTranscriptStore.getState().applyEvent("s", { type: "agent_start" });
		return { kind: "command" };
	});
	await composer("/obsidian-setup").handleSend();
	expect(useTranscriptStore.getState().bySession.s?.agentActive).toBe(true);
});

// ---- @ bot 胶囊（B2a 切流）：Enter 改发 `/bot ask <id> <task>` 进当前会话 ----
it("a subagent chip routes Enter to /bot ask prompt instead of legacy panel dispatchSubagents", async () => {
	pi.prompt.mockResolvedValue({ kind: "agent" });
	await composer(" 列出权限规则字段 ", {
		subagent: "scout",
		attachments: ["docs/a.md"],
		quotes: ["上文"],
	}).handleSend();
	expect(pi.dispatchSubagents).not.toHaveBeenCalled();
	expect(pi.prompt).toHaveBeenCalledWith(
		"s",
		"/bot ask scout > 上文\n\n@docs/a.md\n列出权限规则字段",
		[],
		expect.objectContaining({ clientMessageId: expect.any(String), assistantMessageId: expect.any(String) }),
	);
	expect(setters.setSubagent).toHaveBeenCalledWith(null);
	expect(setters.setText).toHaveBeenCalledWith("");
	expect(setters.setAttachments).toHaveBeenCalledWith([]);
	expect(setters.setQuotes).toHaveBeenCalledWith([]);
});
it("a subagent chip without a task neither dispatches nor prompts", async () => {
	await composer("   ", { subagent: "scout" }).handleSend();
	expect(pi.dispatchSubagents).not.toHaveBeenCalled();
	expect(pi.prompt).not.toHaveBeenCalled();
	expect(setters.setSubagent).not.toHaveBeenCalled();
});
it("images cannot ride along with a subagent dispatch", async () => {
	await composer("任务", { subagent: "scout", images: [{ data: "x", mimeType: "image/png" }] }).handleSend();
	expect(pi.dispatchSubagents).not.toHaveBeenCalled();
	expect(pi.prompt).not.toHaveBeenCalled();
});
it("a rejected /bot ask restores the chip and the draft", async () => {
	pi.prompt.mockRejectedValue(new Error("bash is denied"));
	await composer("任务", { subagent: "scout", attachments: ["a.md"], quotes: ["q"] }).handleSend();
	expect(setters.setSubagent).toHaveBeenLastCalledWith("scout");
	expect(setters.setText).toHaveBeenLastCalledWith("任务");
	expect(setters.setAttachments).toHaveBeenLastCalledWith(["a.md"]);
	expect(setters.setQuotes).toHaveBeenLastCalledWith(["q"]);
	expect(pi.dispatchSubagents).not.toHaveBeenCalled();
});
it("a subagent chip on a draft session without cwd does not dispatch", async () => {
	useSessionsStore.setState({ cwd: null, sessions: [], activeSessionId: "draft:1" } as never);
	await composer("任务", { subagent: "scout", activeSessionId: "draft:1" }).handleSend();
	expect(pi.dispatchSubagents).not.toHaveBeenCalled();
	expect(pi.prompt).not.toHaveBeenCalled();
});

// ---- 未信任项目的信任引导：确认后才发出，拒绝则不发（草稿留着） ----
const trust = (trusted: boolean) => ({ trusted, decision: trusted, protectedResources: true });
function inProject(cwd: string) {
	useSessionsStore.setState({
		activeSessionId: "s",
		sessions: [{ sessionId: "s", cwd, active: true, createdAt: 1, messageCount: 1 }],
	} as never);
}
it("未信任项目：先弹信任确认，用户信任后才发出", async () => {
	inProject("/work/untrusted");
	pi.getProjectTrust.mockResolvedValue(trust(false));
	pi.reviewProjectTrust.mockResolvedValue(trust(true));
	pi.prompt.mockResolvedValue({ kind: "agent" });
	await composer("hello").handleSend();
	expect(pi.reviewProjectTrust).toHaveBeenCalledWith("/work/untrusted");
	expect(pi.reviewProjectTrust.mock.invocationCallOrder[0]).toBeLessThan(
		pi.prompt.mock.invocationCallOrder[0] ?? 0,
	);
});
it("未信任项目：用户选「不信任」就不发送，草稿不清", async () => {
	inProject("/work/untrusted");
	pi.getProjectTrust.mockResolvedValue(trust(false));
	pi.reviewProjectTrust.mockResolvedValue(trust(false));
	await composer("hello").handleSend();
	expect(pi.prompt).not.toHaveBeenCalled();
	expect(setters.setText).not.toHaveBeenCalled();
});
it("已信任项目：不弹信任确认", async () => {
	inProject("/work/trusted");
	pi.getProjectTrust.mockResolvedValue(trust(true));
	pi.prompt.mockResolvedValue({ kind: "agent" });
	await composer("hello").handleSend();
	expect(pi.reviewProjectTrust).not.toHaveBeenCalled();
	expect(pi.prompt).toHaveBeenCalled();
});
it("handleStop merges steering and followUp into existing draft without losing typed text", async () => {
	pi.clearQueue.mockResolvedValue({ steering: ["urgent steer"], followUp: ["next step", "last step"] });
	pi.abort.mockResolvedValue(undefined);
	let draft = "unsent draft";
	const setText = vi.fn((updater: string | ((prev: string) => string)) => {
		draft = typeof updater === "function" ? updater(draft) : updater;
	});
	await composer(draft, { setText }).handleStop();
	expect(draft).toBe("unsent draft\nurgent steer\nnext step\nlast step");
	expect(pi.abort).toHaveBeenCalledWith("s");
});
it("handleQueueAction takeBack appends takenBackText to existing draft without mutating local queue", async () => {
	pi.queueAction.mockResolvedValue({ ok: true, takenBackText: "queued note", pending: [] });
	let draft = "current";
	const setText = vi.fn((updater: string | ((prev: string) => string)) => {
		draft = typeof updater === "function" ? updater(draft) : updater;
	});
	await composer(draft, { setText }).handleQueueAction("q-1", "takeBack");
	expect(pi.queueAction).toHaveBeenCalledWith({ sessionId: "s", itemId: "q-1", action: "takeBack" });
	expect(draft).toBe("current\nqueued note");
});
it("blocks 4th normal message when 3 pending items exist but allows slash commands", async () => {
	pi.prompt.mockResolvedValue({ kind: "command" });
	const three = [
		{ id: "q-1", kind: "steer" as const, pendingOrder: 0, text: "a", createdAt: 1 },
		{ id: "q-2", kind: "followUp" as const, pendingOrder: 1, text: "b", createdAt: 2 },
		{ id: "q-3", kind: "followUp" as const, pendingOrder: 2, text: "c", createdAt: 3 },
	];
	await composer("fourth message", { pendingMessages: three }).handleSend();
	expect(pi.prompt).not.toHaveBeenCalled();
	await composer("/bot status", { pendingMessages: three }).handleSend();
	expect(pi.prompt).toHaveBeenCalled();
});
it("handleQueueAction catches rejected IPC calls without unhandled rejection", async () => {
	pi.queueAction.mockRejectedValueOnce(new Error("mobile readonly blocked"));
	await expect(composer("").handleQueueAction("q-1", "steer")).resolves.toBeUndefined();
});
