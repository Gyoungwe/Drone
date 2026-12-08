// @vitest-environment jsdom
import type { BotSummary } from "@drone/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pi = {
	createSession: vi.fn(),
	listBots: vi.fn().mockResolvedValue([]),
	listAllSessions: vi.fn().mockResolvedValue([]),
	listProjectAllowed: vi.fn().mockResolvedValue([]),
};

vi.mock("../api", () => ({ getPi: () => pi }));

import { setDailyDirForTest } from "../lib/daily";
import { useBotsStore } from "../stores/bots";
import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
import { useUiStore } from "../stores/ui";
import { ComposerChips } from "./blocks/ComposerChips";
import { resolveSessionBot, startBotSession, useDraftBotStore } from "./bot-session";

const BOTS: BotSummary[] = [
	{
		id: "main",
		name: "main",
		description: "主助手",
		source: "builtin",
		avatar: "bee",
		approval: "builtin",
		confirmedBefore: true,
		state: "ready",
		issues: [],
		tools: ["read"],
		enabled: true,
		memoryAccess: { global: "readwrite", project: "readwrite" },
		permission: "ask",
		schedule: [],
		playbooks: [],
		working: false,
		main: true,
		overridesBuiltin: false,
	},
	{
		id: "literature",
		name: "蜻蜓 · 文献助手",
		description: "文献检索与精读",
		source: "builtin",
		avatar: "dragonfly",
		approval: "builtin",
		confirmedBefore: true,
		state: "ready",
		issues: [],
		tools: ["read"],
		enabled: true,
		memoryAccess: { global: "read", project: "readwrite" },
		permission: "ask",
		schedule: [],
		playbooks: [],
		working: false,
		main: false,
		overridesBuiltin: false,
	},
];

beforeEach(() => {
	vi.clearAllMocks();
	useDraftBotStore.getState().reset();
	useBotsStore.setState({
		rows: BOTS.map((bot) => ({ key: bot.id, bot, mainConflict: false })),
		loaded: true,
		loading: false,
		error: null,
		selectedKey: "main",
	});
	useSessionsStore.setState({
		sessions: [],
		activeSessionId: null,
		cwd: "/work/rna",
		currentModel: { provider: "openai", modelId: "gpt-5" },
		thinkingLevel: "medium",
	});
});

afterEach(() => cleanup());

describe("B2a bot-session & ComposerChips", () => {
	it("resolves non-main session bot and ignores main", () => {
		const rows = useBotsStore.getState().rows;
		expect(resolveSessionBot("main", rows)).toBeNull();
		expect(resolveSessionBot(undefined, rows)).toBeNull();
		expect(resolveSessionBot("literature", rows)).toMatchObject({
			id: "literature",
			name: "蜻蜓 · 文献助手",
			avatar: "dragonfly",
		});
	});

	it("startBotSession passes initialBotId to createSession and activates session", async () => {
		pi.createSession.mockResolvedValue({
			sessionId: "s-lit-1",
			cwd: "/work/rna",
			active: true,
			messageCount: 0,
			createdAt: Date.now(),
			botId: "literature",
		});
		const id = await startBotSession("literature", "/work/rna");
		expect(id).toBe("s-lit-1");
		expect(pi.createSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/work/rna", initialBotId: "literature" }),
		);
		expect(useSessionsStore.getState().activeSessionId).toBe("s-lit-1");
	});

	it("shows selected draft bot on ComposerChips and active session botId when locked", () => {
		useDraftBotStore.getState().setDraftBotId("literature");
		const { rerender } = render(<ComposerChips />);
		const chip = screen.getByTestId("v2-composer-bot");
		expect(chip.getAttribute("data-bot-id")).toBe("literature");
		expect(chip.textContent).toContain("蜻蜓 · 文献助手");

		useSessionsStore.setState({
			activeSessionId: "s-lit-1",
			sessions: [
				{
					sessionId: "s-lit-1",
					cwd: "/work/rna",
					active: true,
					messageCount: 2,
					createdAt: 1,
					botId: "literature",
				},
			],
		});
		rerender(<ComposerChips />);
		expect(screen.getByTestId("v2-composer-bot").getAttribute("data-bot-id")).toBe("literature");
	});
});

describe("startBotSession inline mode", () => {
	it("keeps current view, active session, and falls back to daily dir when navigate & activateInMainChat are false", async () => {
		setDailyDirForTest("/home/test/.drone/daily");
		useUiStore.setState({ view: "literature" });
		useSessionsStore.setState({
			activeSessionId: "s-main-1",
			cwd: "/work/rna",
			sessions: [
				{
					sessionId: "s-main-1",
					cwd: "/work/rna",
					active: true,
					messageCount: 1,
					createdAt: 1,
				},
			],
		});
		pi.createSession.mockResolvedValue({
			sessionId: "s-lit-inline",
			cwd: "/home/test/.drone/daily",
			active: true,
			messageCount: 0,
			createdAt: Date.now(),
			botId: "literature",
		});

		const id = await startBotSession("literature", null, {
			navigate: false,
			activateInMainChat: false,
		});
		expect(id).toBe("s-lit-inline");
		expect(pi.createSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/home/test/.drone/daily", initialBotId: "literature" }),
		);
		expect(useUiStore.getState().view).toBe("literature");
		expect(useSessionsStore.getState().activeSessionId).toBe("s-main-1");
		expect(useSessionsStore.getState().cwd).toBe("/work/rna");
		expect(useSessionsStore.getState().sessions.some((s) => s.sessionId === "s-lit-inline")).toBe(true);
		expect(useTranscriptStore.getState().bySession["s-lit-inline"]).toBeUndefined();
		setDailyDirForTest(null);
	});
});
