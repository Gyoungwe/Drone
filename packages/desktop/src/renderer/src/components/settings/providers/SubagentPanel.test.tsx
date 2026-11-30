// @vitest-environment jsdom
import { type PiApi, PROTECTED_KNOWLEDGE_AGENTS, type SubagentInfo } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../../i18n";
import { useSessionsStore } from "../../../stores/sessions";
import { useSettingsStore } from "../../../stores/settings";
import { useUiStore } from "../../../stores/ui";
import { EMPTY_PREFS } from "../../bots/fixtures/bot-fixtures";
import { SubagentPanel } from "./SubagentPanel";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: () => ({
			matches: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
});
vi.stubGlobal("React", React);

const listed: SubagentInfo[] = [
	{ name: "scout", description: "侦察", source: "builtin" },
	{ name: "基金申请助手", description: "我建的", source: "user" },
	...PROTECTED_KNOWLEDGE_AGENTS.map((agent) => ({
		name: agent.name,
		description: agent.label,
		source: "builtin" as const,
	})),
];

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({
		models: [{ provider: "anthropic", id: "opus", label: "Opus", providerName: "Anthropic" }] as never,
	});
	useSettingsStore.setState({ loading: false, subagents: listed, modelPrefs: EMPTY_PREFS, open: true });
	useUiStore.setState({ view: "chat" });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

it("lists only the four internal knowledge-base steps; bots moved to the Bots page", () => {
	render(<SubagentPanel />);
	const models = screen.getAllByRole("combobox", { name: "模型" });
	expect(models).toHaveLength(4);
	for (const agent of PROTECTED_KNOWLEDGE_AGENTS)
		expect(screen.getAllByText(agent.label).length).toBeGreaterThan(0);
	expect(screen.queryByText("scout")).toBeNull();
	expect(screen.queryByText("基金申请助手")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "打开 Bot 页" }));
	expect(useUiStore.getState().view).toBe("bots");
	expect(useSettingsStore.getState().open).toBe(false);
});

it("still changes a knowledge step's model (regression)", async () => {
	const setSubagentModel = vi.fn<PiApi["setSubagentModel"]>(async (agent, model) => ({
		...EMPTY_PREFS,
		subagentModels: model ? { [agent]: model } : {},
	}));
	vi.stubGlobal("pi", { setSubagentModel } satisfies Partial<PiApi>);
	render(<SubagentPanel />);
	const first = PROTECTED_KNOWLEDGE_AGENTS[0]?.name ?? "";
	await act(async () => {
		fireEvent.change(screen.getAllByRole("combobox", { name: "模型" })[0] as HTMLElement, {
			target: { value: "anthropic/opus" },
		});
	});
	expect(setSubagentModel).toHaveBeenCalledWith(first, "anthropic/opus");
	expect(useSettingsStore.getState().modelPrefs?.subagentModels[first]).toBe("anthropic/opus");
});

it("still changes a knowledge step's thinking level (regression)", async () => {
	const setSubagentThinking = vi.fn<PiApi["setSubagentThinking"]>(async (agent, level) => ({
		...EMPTY_PREFS,
		subagentThinking: level ? { [agent]: level } : {},
	}));
	vi.stubGlobal("pi", { setSubagentThinking } satisfies Partial<PiApi>);
	render(<SubagentPanel />);
	const first = PROTECTED_KNOWLEDGE_AGENTS[0]?.name ?? "";
	const selects = screen.getAllByRole("combobox", { name: "思考强度" });
	expect(selects).toHaveLength(4);
	await act(async () => {
		fireEvent.change(selects[0] as HTMLElement, { target: { value: "high" } });
	});
	expect(setSubagentThinking).toHaveBeenCalledWith(first, "high");
	expect(useSettingsStore.getState().modelPrefs?.subagentThinking[first]).toBe("high");
});
