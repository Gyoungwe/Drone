import type { ResearchSkillUpdateState } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const piMock = vi.hoisted(() => ({
	getResearchSkillStatus: vi.fn(
		async (): Promise<ResearchSkillUpdateState> => ({
			phase: "idle",
			packs: [{ id: "nature", repository: "Yuan1z0825/nature-skills", installedCommit: null, skillCount: 0 }],
		}),
	),
	checkResearchSkills: vi.fn(() => Promise.resolve()),
	updateResearchSkills: vi.fn(() => Promise.resolve()),
	onResearchSkillUpdateEvent: vi.fn(),
}));
vi.mock("../api", () => ({ getPi: () => piMock }));

import { initResearchSkillUpdateStore, useResearchSkillUpdateStore } from "./research-skill-update";

const eventSink: { emit?: (state: ResearchSkillUpdateState) => void } = {};

beforeEach(() => {
	vi.clearAllMocks();
	useResearchSkillUpdateStore.setState({ state: null });
	piMock.onResearchSkillUpdateEvent.mockImplementation(
		(callback: (state: ResearchSkillUpdateState) => void) => {
			eventSink.emit = callback;
			return () => undefined;
		},
	);
	initResearchSkillUpdateStore();
});

describe("research skill update store", () => {
	it("loads local status without checking network, and forwards explicit check and update", async () => {
		expect(useResearchSkillUpdateStore.getState().state).toBeNull();
		expect(piMock.checkResearchSkills).not.toHaveBeenCalled();

		await useResearchSkillUpdateStore.getState().loadStatus();
		expect(useResearchSkillUpdateStore.getState().state).toMatchObject({ phase: "idle" });
		expect(piMock.checkResearchSkills).not.toHaveBeenCalled();

		eventSink.emit?.({
			phase: "available",
			packs: [{ id: "nature", repository: "Yuan1z0825/nature-skills", updateAvailable: true }],
			checkedAt: "2026-12-04T00:00:00.000Z",
		});
		expect(useResearchSkillUpdateStore.getState().state).toMatchObject({ phase: "available" });

		await useResearchSkillUpdateStore.getState().check();
		expect(piMock.checkResearchSkills).toHaveBeenCalledOnce();

		await useResearchSkillUpdateStore.getState().update();
		expect(piMock.updateResearchSkills).toHaveBeenCalledOnce();
	});
});
