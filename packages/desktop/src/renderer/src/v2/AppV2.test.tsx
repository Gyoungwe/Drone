// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSessionsStore } from "../stores/sessions";
import { useUiStore } from "../stores/ui";

const calls = vi.hoisted(() => ({
	bootstrap: 0,
	dock: [] as Array<string | null>,
}));

vi.stubGlobal("React", React);
vi.mock("../hooks/use-app-bootstrap", () => ({
	useAppBootstrap: () => {
		calls.bootstrap += 1;
	},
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
vi.mock("../components/tasks/ExampleTaskDialog", () => ({ ExampleTaskDialog: () => null }));
vi.mock("./settings/SettingsSheet", () => ({ SettingsSheet: () => null }));
vi.mock("./onboarding/OnboardingModal", () => ({ OnboardingModal: () => null }));
vi.mock("./conversation/host-prompt", () => ({ useHostPromptBridge: () => undefined }));
vi.mock("./blocks/ConversationBlock", () => ({
	ConversationBlock: () => <div data-testid="conversation" />,
}));
vi.mock("./blocks/DialogLayer", () => ({ DialogLayer: () => null }));
vi.mock("./blocks/ToastStack", () => ({ ToastStack: () => null }));
vi.mock("./blocks/SidebarProjects", () => ({
	SidebarProjects: () => <div data-testid="v2-sidebar-projects" />,
}));
vi.mock("./blocks/SettingsButton", () => ({
	SettingsButton: () => <div data-testid="v2-settings-button" />,
}));
vi.mock("../components/workbench/WorkbenchNav", () => ({
	WorkbenchNav: (props: { sessions: React.ReactNode; account: React.ReactNode }) => (
		<aside data-testid="workbench-nav">
			{props.sessions}
			{props.account}
		</aside>
	),
}));

vi.mock("./bots/BotSettingsView", () => ({ BotSettingsView: () => <div data-testid="v2-bot-settings" /> }));
vi.mock("./projects/ProjectsView", () => ({ ProjectsView: () => <div data-testid="v2-projects" /> }));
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
	calls.bootstrap = 0;
	calls.dock.length = 0;
});

describe("AppV2 home block", () => {
	it("mounts the V2 home block and runs the shared bootstrap", () => {
		useSessionsStore.setState({ activeSessionId: "s-1" });
		render(<AppV2 />);

		expect(screen.getByTestId("v2-home")).toBeTruthy();
		expect(calls.bootstrap).toBeGreaterThan(0);
		// 弹层样式范围：portal 到 body 的弹窗也属于 V2
		expect(document.documentElement.dataset.ui).toBe("v2");
	});

	it("always mounts the confirm layer with the V2 permission card for the active session", () => {
		useSessionsStore.setState({ activeSessionId: "s-2" });
		render(<AppV2 />);

		expect(screen.getByTestId("permission-card")).toBeTruthy();
		expect(screen.getByTestId("v2-confirm-dock").dataset.floating).toBe("true");
		expect(screen.getByTestId("ask-dialog")).toBeTruthy();
		expect(screen.getByTestId("trust-dialog")).toBeTruthy();
		expect(calls.dock.at(-1)).toBe("s-2");
	});
});

describe("AppV2 sidebar", () => {
	it("mounts the sidebar with the V2 project list and settings button next to the home block", () => {
		useSessionsStore.setState({ activeSessionId: "s-3" });
		render(<AppV2 />);

		expect(screen.getByTestId("v2-sidebar-projects")).toBeTruthy();
		expect(screen.getByTestId("v2-settings-button")).toBeTruthy();
		expect(screen.getByTestId("v2-home")).toBeTruthy();
	});

	it("falls back to home for old destinations V2 dropped, keeping the confirm layer", () => {
		useSessionsStore.setState({ activeSessionId: "s-4" });
		for (const view of ["plugin:demo:view"] as const) {
			useUiStore.setState({ view });
			const { unmount } = render(<AppV2 />);
			expect(screen.getByTestId("v2-home")).toBeTruthy();
			expect(screen.getByTestId("permission-card")).toBeTruthy();
			unmount();
		}
	});
});

describe("AppV2 bots", () => {
	it("the sidebar Bot entry opens the V2 bot settings page", async () => {
		useSessionsStore.setState({ activeSessionId: "s-5" });
		useUiStore.setState({ view: "bots" });
		render(<AppV2 />);
		expect(await screen.findByTestId("v2-bot-settings")).toBeTruthy();
	});
});

describe("AppV2 projects", () => {
	it("the sidebar Projects entry opens the V2 project space", async () => {
		useSessionsStore.setState({ activeSessionId: "s-7" });
		useUiStore.setState({ view: "projects" });
		render(<AppV2 />);
		expect(await screen.findByTestId("v2-projects")).toBeTruthy();
	});
});

describe("AppV2 skills", () => {
	it("the sidebar skills entry opens the V2 skills and connections page", async () => {
		useSessionsStore.setState({ activeSessionId: "s-6" });
		useUiStore.setState({ view: "skills" });
		render(<AppV2 />);
		expect(await screen.findByTestId("v2-skills")).toBeTruthy();
	});
});

describe("AppV2 knowledge and memory", () => {
	it("opens the merged knowledge and memory page on its knowledge layer", async () => {
		useSessionsStore.setState({ activeSessionId: "s-7" });
		useUiStore.setState({ view: "knowledge" });
		render(<AppV2 />);
		expect((await screen.findByTestId("v2-knowledge")).dataset.layer).toBe("knowledge");
	});

	it("the old memory destination opens the same page on its memory layer", async () => {
		useSessionsStore.setState({ activeSessionId: "s-8" });
		useUiStore.setState({ view: "memory" });
		render(<AppV2 />);
		expect((await screen.findByTestId("v2-knowledge")).dataset.layer).toBe("memory");
	});
});
