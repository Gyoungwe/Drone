// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const piHolder = vi.hoisted(() => ({
	current: null as Record<string, unknown> | null,
}));

vi.mock("../api", () => ({
	getPi: () => piHolder.current,
}));

import { useHandoffAttentionStore } from "./handoff-attention";
import {
	initResearchSkillUpdateStore,
	resetResearchSkillUpdateStore,
	useResearchSkillUpdateStore,
} from "./research-skill-update";
import { initUpdateStore, resetUpdateStore, useUpdateStore } from "./update";

afterEach(() => {
	resetUpdateStore();
	resetResearchSkillUpdateStore();
	useHandoffAttentionStore.getState().reset();
	useUpdateStore.setState({ state: null });
	useResearchSkillUpdateStore.setState({ state: null });
});

describe("event stores rebind after reset", () => {
	it("unsubscribes and re-subscribes update and research-skill-update stores on new window.pi", () => {
		const unsubUpdate1 = vi.fn();
		const unsubSkill1 = vi.fn();
		let onUpdate2: ((s: { status: string }) => void) | undefined;
		let onSkill2: ((s: { status: string }) => void) | undefined;

		piHolder.current = {
			onUpdateEvent: vi.fn(() => unsubUpdate1),
			onResearchSkillUpdateEvent: vi.fn(() => unsubSkill1),
		};
		const disposeUpdate = initUpdateStore();
		const disposeSkill = initResearchSkillUpdateStore();
		disposeUpdate();
		disposeSkill();
		expect(unsubUpdate1).toHaveBeenCalledTimes(1);
		expect(unsubSkill1).toHaveBeenCalledTimes(1);

		piHolder.current = {
			onUpdateEvent: vi.fn((cb: (s: { status: string }) => void) => {
				onUpdate2 = cb;
				return () => undefined;
			}),
			onResearchSkillUpdateEvent: vi.fn((cb: (s: { status: string }) => void) => {
				onSkill2 = cb;
				return () => undefined;
			}),
		};
		initUpdateStore();
		initResearchSkillUpdateStore();
		onUpdate2?.({ status: "available" });
		onSkill2?.({ status: "checking" });
		expect(useUpdateStore.getState().state).toEqual({ status: "available" });
		expect(useResearchSkillUpdateStore.getState().state).toEqual({ status: "checking" });
	});

	it("resets handoff attention subscription so a new window.pi receives handoff events", async () => {
		const unsub1 = vi.fn();
		const onHandoff2 = vi.fn(() => () => undefined);
		piHolder.current = {
			onHandoffChanged: vi.fn(() => unsub1),
			listBots: vi.fn(async () => []),
		};
		await useHandoffAttentionStore.getState().start(null);
		expect(useHandoffAttentionStore.getState().started).toBe(true);

		useHandoffAttentionStore.getState().reset();
		expect(unsub1).toHaveBeenCalledTimes(1);
		expect(useHandoffAttentionStore.getState().started).toBe(false);

		piHolder.current = {
			onHandoffChanged: onHandoff2,
			listBots: vi.fn(async () => []),
		};
		await useHandoffAttentionStore.getState().start(null);
		expect(onHandoff2).toHaveBeenCalledTimes(1);
	});
});
