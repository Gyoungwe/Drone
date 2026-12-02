// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSessionsStore } from "../stores/sessions";

const calls = vi.hoisted(() => ({
	bootstrap: [] as Array<string | null>,
	dock: [] as Array<{ sessionId: string | null; hideComposer: boolean }>,
	home: [] as Array<{ discovery?: boolean; cards?: boolean }>,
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
vi.mock("../components/chat/EmptyState", () => ({
	EmptyState: (props: { discovery?: boolean; cards?: boolean }) => {
		calls.home.push(props);
		return <div data-testid="legacy-home" />;
	},
}));
vi.mock("../components/session/ApprovalDock", () => ({
	ApprovalDock: (props: { sessionId: string | null; hideComposer: boolean }) => {
		calls.dock.push(props);
		return <div data-testid="approval-dock" />;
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
vi.mock("../components/ui/ContextMenu", () => ({ ContextMenuHost: () => null }));
vi.mock("../components/Toaster", () => ({ Toaster: () => null }));

import { AppV2 } from "./AppV2";

afterEach(() => {
	cleanup();
	calls.bootstrap.length = 0;
	calls.dock.length = 0;
	calls.home.length = 0;
});

describe("AppV2 home block", () => {
	it("mounts the legacy home inside the V2 shell and runs the shared bootstrap", () => {
		useSessionsStore.setState({ activeSessionId: "s-1" });
		render(<AppV2 />);

		expect(screen.getByTestId("v2-home").contains(screen.getByTestId("legacy-home"))).toBe(true);
		expect(calls.bootstrap).toContain("s-1");
		expect(calls.home.at(-1)).toEqual({ discovery: false, cards: false });
	});

	it("always mounts the confirm layer, with the approval dock never rendering a second composer", () => {
		useSessionsStore.setState({ activeSessionId: "s-2" });
		render(<AppV2 />);

		expect(screen.getByTestId("approval-dock")).toBeTruthy();
		expect(screen.getByTestId("ask-dialog")).toBeTruthy();
		expect(screen.getByTestId("trust-dialog")).toBeTruthy();
		expect(calls.dock.at(-1)).toEqual({ sessionId: "s-2", hideComposer: true });
	});
});
