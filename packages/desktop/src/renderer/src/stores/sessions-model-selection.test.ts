import type { AvailableModel, SessionMeta } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const piMock = vi.hoisted(() => ({
	listModels: vi.fn(),
	loadUiState: vi.fn(),
	saveUiState: vi.fn(async () => undefined),
}));
vi.mock("../api", () => ({ getPi: () => piMock }));

import { createSessionModelActions } from "./sessions-model-selection";

interface State {
	sessions: SessionMeta[];
	activeSessionId: string | null;
	models: AvailableModel[];
	currentModel: { provider: string; modelId: string } | null;
	thinkingLevel: string;
}

describe("loadModels draft fallback", () => {
	beforeEach(() => vi.clearAllMocks());

	it("moves idle drafts off disabled models without changing real sessions", async () => {
		const disabled = { provider: "p", modelId: "disabled" };
		const available: AvailableModel = {
			provider: "p",
			providerName: "Provider",
			id: "available",
			label: "Available",
			authed: true,
		};
		const draftId = "draft:one";
		piMock.listModels.mockResolvedValue([available]);
		piMock.loadUiState.mockResolvedValue({ currentModel: disabled, thinkingLevel: "medium" });
		let state: State = {
			sessions: [
				{
					sessionId: draftId,
					cwd: "/proj",
					active: true,
					messageCount: 0,
					createdAt: 1,
					modifiedAt: 1,
					model: disabled,
				},
				{
					sessionId: "live",
					cwd: "/proj",
					sessionFile: "/tmp/live.jsonl",
					active: true,
					messageCount: 0,
					createdAt: 1,
					model: disabled,
				},
			],
			activeSessionId: draftId,
			models: [{ ...available, ...disabled, label: "Disabled" }, available],
			currentModel: disabled,
			thinkingLevel: "medium",
		};
		const set = (update: Partial<State> | ((current: State) => Partial<State>)) => {
			state = { ...state, ...(typeof update === "function" ? update(state) : update) };
		};
		const get = () => state;
		const actions = createSessionModelActions(
			set,
			get,
			(sessionId) => sessionId?.startsWith("draft:") ?? false,
			(current) => current.sessions.find((session) => session.sessionId === current.activeSessionId),
		);

		await actions.loadModels();

		expect(state.currentModel).toEqual({ provider: "p", modelId: "available" });
		expect(state.sessions[0]?.model).toEqual({ provider: "p", modelId: "available" });
		expect(state.sessions[1]?.model).toEqual(disabled);
		expect(piMock.saveUiState).not.toHaveBeenCalled();
	});
});
