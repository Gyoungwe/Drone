// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useHandoffAttentionStore } from "../../stores/handoff-attention";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { BotsView } from "./BotsView";
import { bot, botsBridge, runRecord } from "./fixtures/bot-fixtures";
import { fileEvidence, handoff, handoffBridge, report } from "./fixtures/handoff-fixtures";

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

// T673 scenarios 4 and 10, the renderer half (the backend half is bot-mode-rule4-sdk and
// bot-mode-draft-bots-sdk). Rule 4: the review bot's task card says how many points were dropped for lack
// of grounds. Draft bots: on the Bots page the literature and knowledge bots say they cannot take work yet
// and offer no message box; the analysis and review bots do.

/** The roster as shipped today: analysis and review ready, literature and knowledge drafts. */
function roster() {
	return [
		bot("main", { name: "main", avatar: "bee", main: true }),
		bot("literature", { name: "文献", avatar: "dragonfly", state: "draft", issues: [{ code: "draft" }] }),
		bot("knowledge", { name: "知识", avatar: "ant", state: "draft", issues: [{ code: "draft" }] }),
		bot("analysis", { name: "分析", avatar: "beetle" }),
		bot("review", { name: "审核", avatar: "mantis" }),
	];
}

/** The review the backend scenario produces: one grounded finding kept, one without grounds dropped. */
const reviewed = handoff("r-review", {
	toBotId: "review",
	toBotName: "审核",
	report: report("issue", {
		summary: "结果表里有一处有依据的问题。",
		findings: [
			{ summary: "第 2 行校正后 p 值为空而原始 p 值不为空", evidence: [fileEvidence("结果表 第 2 行", 2)] },
		],
		droppedFindings: 1,
		dropped: [{ index: 1, summary: "校正后 p 值那一列可能有问题", reason: "no evidence" }],
	}),
});

beforeEach(() => {
	localStorage.clear();
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null, models: [] });
	useSettingsStore.setState({ modelPrefs: null, open: false });
	useBotsStore.setState(useBotsStore.getInitialState());
	useHandoffAttentionStore.setState(useHandoffAttentionStore.getInitialState());
	const runs = {
		review: [runRecord("review", { runId: "r-review", handoffId: "r-review", botName: "审核" })],
	};
	vi.stubGlobal("pi", { ...botsBridge(roster(), runs), ...handoffBridge([reviewed]) });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

async function openBot(name: RegExp): Promise<HTMLElement> {
	const list = await screen.findByRole("listbox", { name: "Bot 名册" });
	fireEvent.click(await within(list).findByRole("option", { name }));
	return screen.findByRole("article");
}

describe("规则 4：任务书卡上显示没被采纳的意见条数", () => {
	it("shows the dropped count on the review bot's card and only the grounded finding", async () => {
		render(<BotsView />);
		await openBot(/^审核/u);
		const history = await screen.findByRole("region", { name: "历次工作" });
		const row = await waitFor(() => history.querySelector('[data-run="r-review"]') as HTMLElement);
		const toggle = within(row).queryByRole("button", { name: "看任务书与回报" });
		if (toggle) fireEvent.click(toggle);
		const card = within(row).getByRole("region", { name: "任务书与回报" });
		expect(card.textContent).toContain("有 1 条意见因为没有依据没被采纳。");
		expect(card.textContent).toContain("第 2 行校正后 p 值为空而原始 p 值不为空");
		expect(card.textContent).not.toContain("校正后 p 值那一列可能有问题");
	});
});

describe("草稿 bot：不能派活、没有发消息入口", () => {
	it.each([[/^文献/u], [/^知识/u]])("%s shows the draft note and no message box", async (name) => {
		render(<BotsView />);
		const detail = await openBot(name);
		expect(detail.textContent).toContain("工作方案还没写好，暂不能派活。");
		expect(within(detail).queryByText("发一条消息给它")).toBeNull();
		expect(within(detail).queryByRole("button", { name: "发送" })).toBeNull();
	});

	it.each([[/^分析/u], [/^审核/u]])("%s offers the message box", async (name) => {
		render(<BotsView />);
		const detail = await openBot(name);
		await waitFor(() => expect(within(detail).getByText("发一条消息给它")).toBeTruthy());
		expect(detail.textContent).not.toContain("暂不能派活");
	});
});
