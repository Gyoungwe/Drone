// @vitest-environment jsdom
import type { AskRequest, PermissionRequest, TrustRequest } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../i18n";
import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
import { useUiStore } from "../stores/ui";

const handlers = vi.hoisted(() => ({
	permission: null as ((req: PermissionRequest) => void) | null,
	permissionResolved: null as ((res: { sessionId: string; requestId: string }) => void) | null,
	trust: null as ((req: TrustRequest) => void) | null,
	ask: null as ((req: AskRequest) => void) | null,
	askResolved: null as ((res: { sessionId: string; requestId: string }) => void) | null,
}));

const BOT_SUMMARY = {
	id: "helper",
	name: "helper",
	description: "Helper bot",
	source: "project" as const,
	approval: "pending" as const,
	confirmedBefore: false,
	state: "unapproved" as const,
	issues: [],
	tools: ["read", "bash"],
	enabled: true,
	memoryAccess: { global: "readwrite" as const, project: "readwrite" as const },
	permission: "full" as const,
	schedule: [],
	playbooks: [],
	working: false,
	main: false,
	overridesBuiltin: false,
	digest: "a".repeat(64),
	path: "/work/project/.pi/agents/helper.md",
};

const pi = vi.hoisted(() => ({
	onEvent: vi.fn(() => () => undefined),
	onPermissionRequest: vi.fn((cb: (req: PermissionRequest) => void) => {
		handlers.permission = cb;
		return () => {
			handlers.permission = null;
		};
	}),
	onPermissionResolved: vi.fn((cb: (res: { sessionId: string; requestId: string }) => void) => {
		handlers.permissionResolved = cb;
		return () => {
			handlers.permissionResolved = null;
		};
	}),
	onTrustRequest: vi.fn((cb: (req: TrustRequest) => void) => {
		handlers.trust = cb;
		return () => {
			handlers.trust = null;
		};
	}),
	onAskRequest: vi.fn((cb: (req: AskRequest) => void) => {
		handlers.ask = cb;
		return () => {
			handlers.ask = null;
		};
	}),
	onAskResolved: vi.fn((cb: (res: { sessionId: string; requestId: string }) => void) => {
		handlers.askResolved = cb;
		return () => {
			handlers.askResolved = null;
		};
	}),
	onUiPluginsEvent: vi.fn(() => () => undefined),
	setAttentionBadge: vi.fn(async () => undefined),
	respondPermission: vi.fn(async () => true),
	respondTrust: vi.fn(async () => true),
	respondAsk: vi.fn(async () => true),
	listBots: vi.fn(async () => [BOT_SUMMARY]),
	getBot: vi.fn(async () => ({ ...BOT_SUMMARY, prompt: "Inspect project files carefully." })),
}));

vi.stubGlobal("React", React);
vi.mock("../api", () => ({ getPi: () => pi }));
vi.mock("../hooks/use-app-bootstrap", () => ({ useAppBootstrap: () => undefined }));
vi.mock("./conversation/host-prompt", () => ({ useHostPromptBridge: () => undefined }));
vi.mock("./blocks/HomeBlock", () => ({ HomeBlock: () => <section data-testid="v2-home" /> }));
vi.mock("./blocks/ConversationBlock", () => ({
	ConversationBlock: () => <div data-testid="conversation" />,
}));
vi.mock("./skills/SkillsView", () => ({ SkillsView: () => <div data-testid="v2-skills" /> }));
vi.mock("./blocks/DialogLayer", () => ({ DialogLayer: () => null }));
vi.mock("./blocks/ToastStack", () => ({ ToastStack: () => null }));
vi.mock("./settings/SettingsSheet", () => ({ SettingsSheet: () => null }));
vi.mock("./settings/v2-prefs", () => ({ useApplyV2Prefs: () => undefined }));
vi.mock("../components/tasks/ExampleTaskDialog", () => ({ ExampleTaskDialog: () => null }));
vi.mock("../components/knowledge/KnowledgeUiRoot", () => ({ KnowledgeUiRoot: () => null }));
vi.mock("../components/workbench/WorkbenchNav", () => ({ WorkbenchNav: () => <aside /> }));

import { AppV2 } from "./AppV2";

const SESSION_ID = "s-sec-1";

beforeEach(() => {
	vi.clearAllMocks();
	useI18nStore.setState({ language: "en" });
	useUiStore.setState({ view: "chat" });
	useSessionsStore.setState({
		activeSessionId: SESSION_ID,
		cwd: "/work/project",
		sessions: [
			{
				sessionId: SESSION_ID,
				sessionFile: "/sessions/s-sec-1.jsonl",
				cwd: "/work/project",
				active: true,
				createdAt: 1,
				messageCount: 0,
			},
		],
	});
	useTranscriptStore.getState().resetSession(SESSION_ID);
});

afterEach(() => {
	cleanup();
	useTranscriptStore.getState().resetSession(SESSION_ID);
});

describe("AppV2 shell security baseline: permissions and bot confirmation", () => {
	it("mounts PermissionCard under AppV2, hides Allow Always on sessionOnly, and sends answers", async () => {
		render(<AppV2 />);
		act(() => {
			handlers.permission?.({
				id: "perm-1",
				sessionId: SESSION_ID,
				title: "bash: rm -rf build",
				message: "Irreversible command\n\nrm -rf build",
				kind: "command",
				sessionOnly: true,
			});
		});

		const card = await screen.findByTestId("v2-permission-card");
		expect(card.textContent).toContain("rm -rf build");
		expect(screen.queryByRole("button", { name: /always/i })).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: /deny/i }));
		await waitFor(() => expect(pi.respondPermission).toHaveBeenCalledWith("perm-1", "deny"));
	});

	it("mounts bot first-dispatch confirmation with preview, blocks Enter shortcut, and responds on click", async () => {
		render(<AppV2 />);
		const digest = "a".repeat(64);
		act(() => {
			handlers.permission?.({
				id: "perm-bot-1",
				sessionId: SESSION_ID,
				title: `Run bot "helper" from its definition file? (${digest.slice(0, 12)})`,
				message: [
					"Name: helper",
					"Source: this project's .pi/agents",
					"File: /work/project/.pi/agents/helper.md",
					`Content SHA-256: ${digest}`,
					"Tools: read, bash",
					"Permission: full (auto-allows routine tool confirmations; irreversible actions still ask)",
				].join("\n"),
				kind: "bot-definition",
				sessionOnly: true,
			});
		});

		const card = await screen.findByTestId("v2-permission-card");
		// The widened-access lines the backend adds must stay visible next to the definition preview.
		expect(card.textContent).toContain("Permission: full");
		const preview = await screen.findByTestId("bot-confirm-preview");
		await waitFor(() => expect(preview.textContent).toContain("Inspect project files carefully."));
		expect(screen.queryByRole("button", { name: /always|this session/i })).toBeNull();

		fireEvent.keyDown(window, { key: "Enter" });
		expect(pi.respondPermission).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: /allow|confirm/i }));
		await waitFor(() => expect(pi.respondPermission).toHaveBeenCalledWith("perm-bot-1", "allow"));
	});
});

describe("AppV2 shell security baseline: ask cards and trust dialog", () => {
	it("mounts InlineAskCard under AppV2 and submits answers via respondAsk", async () => {
		render(<AppV2 />);
		act(() => {
			handlers.ask?.({
				id: "ask-inline-1",
				sessionId: SESSION_ID,
				toolCallId: "tc-inline-1",
				title: "Choose format",
				questions: [
					{
						id: "fmt",
						label: "Format",
						prompt: "Which output format?",
						type: "single",
						required: true,
						options: [
							{ value: "csv", label: "CSV table" },
							{ value: "json", label: "JSON file" },
						],
					},
				],
			});
		});

		fireEvent.click(await screen.findByText("CSV table"));
		fireEvent.click(screen.getByRole("button", { name: /submit|confirm|send|done/i }));
		await waitFor(() =>
			expect(pi.respondAsk).toHaveBeenCalledWith(
				"ask-inline-1",
				expect.objectContaining({
					kind: "answer",
					answers: expect.objectContaining({ fmt: expect.objectContaining({ values: ["csv"] }) }),
				}),
			),
		);
	});

	it("mounts AskDialog drawer for complex requests under AppV2 and responds via respondAsk", async () => {
		render(<AppV2 />);
		act(() => {
			handlers.ask?.({
				id: "ask-drawer-1",
				sessionId: SESSION_ID,
				toolCallId: "tc-drawer-1",
				title: "Review deployment plan",
				proposal: {
					proposalHash: "h-1",
					recommendation: { value: "proceed", reason: "Low risk" },
					risks: ["Requires brief restart"],
				},
				questions: [
					{
						id: "decision",
						label: "Decision",
						prompt: "Approve plan?",
						type: "single",
						required: true,
						options: [
							{ value: "proceed", label: "Proceed" },
							{ value: "stop", label: "Stop" },
						],
					},
				],
			});
		});

		expect(await screen.findByTestId("decision-proposal")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
		await waitFor(() => expect(pi.respondAsk).toHaveBeenCalledWith("ask-drawer-1", { kind: "cancel" }));
	});
});

describe("AppV2 shell security baseline: trust dialog", () => {
	it("mounts TrustDialog under AppV2 even on non-chat views and responds via respondTrust", async () => {
		useUiStore.setState({ view: "skills" });
		render(<AppV2 />);
		act(() => {
			handlers.trust?.({
				id: "trust-1",
				cwd: "/work/untrusted-repo",
				options: [{ key: "deny" }, { key: "trust" }],
			});
		});

		const dialog = await screen.findByTestId("trust-dialog");
		expect(dialog.textContent).toContain("/work/untrusted-repo");
		fireEvent.click(screen.getByRole("button", { name: /^trust$/i }));
		await waitFor(() => expect(pi.respondTrust).toHaveBeenCalledWith("trust-1", 1));
	});
});
