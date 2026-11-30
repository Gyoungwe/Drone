// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { enBots } from "../../i18n/sections/bots.en";
import { zhBots } from "../../i18n/sections/bots.zh";
import { enHandoffs } from "../../i18n/sections/handoffs.en";
import { zhHandoffs } from "../../i18n/sections/handoffs.zh";
import { enMemoryPage } from "../../i18n/sections/memory-page.en";
import { zhMemoryPage } from "../../i18n/sections/memory-page.zh";
import { useHandoffAttentionStore } from "../../stores/handoff-attention";
import { useSessionsStore } from "../../stores/sessions";
import { memoryBridge, tooLargeRevision } from "../memory/fixtures/memory-fixtures";
import { MemoryView } from "../memory/MemoryView";
import { BotRunHistory } from "./BotRunHistory";
import { botsBridge, morningRoster, runRecord } from "./fixtures/bot-fixtures";
import {
	blockedWithQuestions,
	handoff,
	handoffBridge,
	outputEvidence,
	report,
} from "./fixtures/handoff-fixtures";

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

/** 设计与代码里的叫法，不许出现在界面上（定稿第四节）。 */
const INTERNAL = /handoff|verdict|actor|ledger|hash|sha-?256|observation|revision/iu;

function keyPaths(value: unknown, prefix = ""): string[] {
	if (typeof value !== "object" || value === null) return [prefix];
	return Object.entries(value).flatMap(([key, child]) => keyPaths(child, prefix ? `${prefix}.${key}` : key));
}

function leaves(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return typeof value === "object" && value !== null ? Object.values(value).flatMap(leaves) : [];
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("新增文案：中英键一致，没有内部名词", () => {
	it.each([
		["handoffs", zhHandoffs, enHandoffs],
		["memoryPage", zhMemoryPage, enMemoryPage],
		["bots", zhBots, enBots],
	])("%s has the same keys in both languages", (_name, zh, en) => {
		expect(keyPaths(en).sort()).toEqual(keyPaths(zh).sort());
		for (const text of [...leaves(zh), ...leaves(en)]) expect(text).not.toMatch(INTERNAL);
	});
});

async function renderedText(language: "zh" | "en"): Promise<string> {
	useI18nStore.setState({ language });
	useHandoffAttentionStore.setState(useHandoffAttentionStore.getInitialState());
	const records = [
		blockedWithQuestions("w-1"),
		handoff("w-2", {
			report: report("issue", {
				droppedFindings: 1,
				findings: [{ summary: "列名对不上", evidence: [outputEvidence(true)] }],
			}),
			verdictChanged: true,
		}),
		handoff("w-3", {
			report: report("blocked", { author: "host", hostReason: "run-interrupted", evidence: [] }),
		}),
		handoff("w-4"),
	];
	const runs = records.map((record) =>
		runRecord("analysis", { runId: record.runId, handoffId: record.handoffId }),
	);
	const memory = memoryBridge();
	tooLargeRevision(memory);
	vi.stubGlobal("pi", {
		...memory,
		...botsBridge(morningRoster(), { analysis: runs }),
		...handoffBridge(records),
	});
	useSessionsStore.setState({ cwd: "/work/rice-drought" });
	const { container } = render(
		<>
			<BotRunHistory botId="analysis" />
			<MemoryView />
		</>,
	);
	await waitFor(() => expect(container.querySelectorAll("[data-testid=handoff-badges]")).toHaveLength(3));
	await act(async () => {
		for (const button of screen.queryAllByRole("button", { expanded: false })) fireEvent.click(button);
	});
	await act(async () => {
		for (const button of screen.queryAllByRole("button", { expanded: false })) fireEvent.click(button);
	});
	return container.textContent ?? "";
}

describe("新增组件渲染出的文字", () => {
	it.each(["zh", "en"] as const)("shows no internal names (%s)", async (language) => {
		const text = await renderedText(language);
		expect(text.length).toBeGreaterThan(500);
		expect(text).not.toMatch(INTERNAL);
	});
});
