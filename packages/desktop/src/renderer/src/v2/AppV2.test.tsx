// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../i18n";
import { useSessionsStore } from "../stores/sessions";
import { useUiStore } from "../stores/ui";

const calls = vi.hoisted(() => ({
	bootstrap: [] as Array<string | null>,
	dock: [] as Array<string | null>,
}));

vi.stubGlobal("React", React);
vi.mock("../hooks/use-app-bootstrap", () => ({
	useAppBootstrap: (id: string | null) => calls.bootstrap.push(id),
}));
vi.mock("../hooks/use-confirm-requests", () => ({
	useConfirmRequests: () => ({
		inlineAsk: undefined,
		drawerAsks: [],
		trustRequests: [],
		respondAsk: vi.fn(),
		respondTrust: vi.fn(),
		askReceivedTime: () => 0,
	}),
}));
vi.mock("./blocks/HomeBlock", () => ({ HomeBlock: () => <section data-testid="v2-home" /> }));
vi.mock("./blocks/PermissionCard", () => ({
	PermissionCard: (props: { sessionId: string | null }) => {
		calls.dock.push(props.sessionId);
		return <div data-testid="permission-card" />;
	},
}));
vi.mock("../components/session/AskDialog", () => ({ AskDialog: () => <div data-testid="ask-dialog" /> }));
vi.mock("../components/session/TrustDialog", () => ({
	TrustDialog: () => <div data-testid="trust-dialog" />,
}));
vi.mock("../components/chat/InlineAskCard", () => ({ InlineAskCard: () => null }));
vi.mock("../components/settings/SettingsDialog", () => ({ SettingsDialog: () => null }));
vi.mock("../components/tasks/ExampleTaskDialog", () => ({ ExampleTaskDialog: () => null }));
vi.mock("../components/knowledge/KnowledgeUiRoot", () => ({ KnowledgeUiRoot: () => null }));
vi.mock("./settings/SettingsSheet", () => ({ SettingsSheet: () => null }));
vi.mock("./conversation/host-prompt", () => ({ useHostPromptBridge: () => undefined }));
vi.mock("./blocks/ConversationBlock", () => ({
	ConversationBlock: () => <div data-testid="conversation" />,
}));
vi.mock("./blocks/DialogLayer", () => ({ DialogLayer: () => null }));
vi.mock("./blocks/ToastStack", () => ({ ToastStack: () => null }));
vi.mock("../components/workbench/WorkbenchNav", () => ({
	WorkbenchNav: (props: { counts?: boolean; mergeMemory?: boolean }) => (
		<aside
			data-testid="workbench-nav"
			data-counts={String(props.counts)}
			data-merge-memory={String(props.mergeMemory)}
		/>
	),
}));

vi.mock("./bots/BotSettingsView", () => ({ BotSettingsView: () => <div data-testid="v2-bot-settings" /> }));
vi.mock("./skills/SkillsView", () => ({ SkillsView: () => <div data-testid="v2-skills" /> }));
vi.mock("./knowledge/KnowledgeMemoryView", () => ({
	KnowledgeMemoryView: (props: { initialLayer?: string }) => (
		<div data-testid="v2-knowledge" data-layer={props.initialLayer} />
	),
}));

import { AppV2 } from "./AppV2";

afterEach(() => {
	cleanup();
	useUiStore.setState({ view: "chat" });
	calls.bootstrap.length = 0;
	calls.dock.length = 0;
});

describe("AppV2 home block", () => {
	it("mounts the V2 home block and runs the shared bootstrap", () => {
		useSessionsStore.setState({ activeSessionId: "s-1" });
		render(<AppV2 />);

		expect(screen.getByTestId("v2-home")).toBeTruthy();
		expect(calls.bootstrap).toContain("s-1");
		// 弹层样式范围：portal 到 body 的弹窗也属于 V2
		expect(document.documentElement.dataset.ui).toBe("v2");
	});

	it("always mounts the confirm layer with the V2 permission card for the active session", () => {
		useSessionsStore.setState({ activeSessionId: "s-2" });
		render(<AppV2 />);

		expect(screen.getByTestId("permission-card")).toBeTruthy();
		expect(screen.getByTestId("ask-dialog")).toBeTruthy();
		expect(screen.getByTestId("trust-dialog")).toBeTruthy();
		expect(calls.dock.at(-1)).toBe("s-2");
	});
});

describe("AppV2 sidebar", () => {
	it("mounts the legacy sidebar next to the home block", () => {
		useSessionsStore.setState({ activeSessionId: "s-3" });
		render(<AppV2 />);

		expect(screen.getByTestId("workbench-nav").dataset.counts).toBe("false");
		expect(screen.getByTestId("v2-home")).toBeTruthy();
	});

	it("shows a not-built page naming the destination for sidebar entries V2 has not built", () => {
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({ activeSessionId: "s-4" });
		useUiStore.setState({ view: "projects" });
		render(<AppV2 />);

		expect(screen.queryByTestId("v2-home")).toBeNull();
		expect(screen.getByTestId("v2-not-built").textContent).toContain("还没搭");
		expect(screen.getByTestId("permission-card")).toBeTruthy();
	});
});

describe("AppV2 bots", () => {
	it("the sidebar Bot entry opens the V2 bot settings page", () => {
		useSessionsStore.setState({ activeSessionId: "s-5" });
		useUiStore.setState({ view: "bots" });
		render(<AppV2 />);
		expect(screen.getByTestId("v2-bot-settings")).toBeTruthy();
		expect(screen.queryByTestId("v2-not-built")).toBeNull();
	});
});

describe("AppV2 skills", () => {
	it("the sidebar skills entry opens the V2 skills and connections page", () => {
		useSessionsStore.setState({ activeSessionId: "s-6" });
		useUiStore.setState({ view: "skills" });
		render(<AppV2 />);
		expect(screen.getByTestId("v2-skills")).toBeTruthy();
		expect(screen.queryByTestId("v2-not-built")).toBeNull();
	});
});

describe("AppV2 knowledge and memory", () => {
	it("merges knowledge and memory into one sidebar entry and one page", () => {
		useSessionsStore.setState({ activeSessionId: "s-7" });
		useUiStore.setState({ view: "knowledge" });
		render(<AppV2 />);
		expect(screen.getByTestId("workbench-nav").dataset.mergeMemory).toBe("true");
		expect(screen.getByTestId("v2-knowledge").dataset.layer).toBe("knowledge");
	});

	it("the old memory destination opens the same page on its memory layer", () => {
		useSessionsStore.setState({ activeSessionId: "s-8" });
		useUiStore.setState({ view: "memory" });
		render(<AppV2 />);
		expect(screen.getByTestId("v2-knowledge").dataset.layer).toBe("memory");
		expect(screen.queryByTestId("v2-not-built")).toBeNull();
	});
});
