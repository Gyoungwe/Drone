// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useSubagentsStore } from "../../stores/subagents";
import { useUiStore } from "../../stores/ui";
import { WorkbenchNav } from "../workbench/WorkbenchNav";
import { BotsView } from "./BotsView";
import { bot, botsBridge, morningRoster, panelRun, runRecord } from "./fixtures/bot-fixtures";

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

function Shell() {
	const view = useUiStore((s) => s.view);
	return (
		<>
			<WorkbenchNav />
			{view === "bots" && <BotsView />}
		</>
	);
}

/** 早晨的状态：两件事等她定（自建 bot 等回复、scout 等审批），审核上一次没做成，文献正在工作。 */
function morning() {
	const runs = {
		"bot-0123456789abcdef": [
			runRecord("bot-0123456789abcdef", {
				runId: "r2",
				status: "running",
				childSessionId: "c2",
				botName: "基金申请助手",
				source: "user",
			}),
			runRecord("bot-0123456789abcdef", {
				runId: "r1",
				status: "done",
				sessionFile: "/s/r1.jsonl",
				botName: "基金申请助手",
				source: "user",
				startedAt: Date.UTC(2026, 10, 24, 1),
			}),
		],
		review: [runRecord("review", { status: "error", error: "样本名对不上" })],
	};
	const bridge = botsBridge(morningRoster(), runs);
	vi.stubGlobal("pi", bridge);
	useSubagentsStore.setState({
		runsBySession: {
			s1: {
				a: panelRun("基金申请助手", { runId: "a", source: "user", status: "needs_reply" }),
				b: panelRun("scout", { runId: "b", status: "waiting_approval" }),
				c: panelRun("scout", { runId: "c", status: "done" }),
			},
		},
	});
	return bridge;
}

beforeEach(() => {
	localStorage.setItem("drone.sidebar.collapsed", "1");
	useI18nStore.setState({ language: "zh" });
	useUiStore.setState({ view: "chat" });
	useSessionsStore.setState({ cwd: null, models: [] });
	useSettingsStore.setState({ modelPrefs: null, open: false });
	useBotsStore.setState(useBotsStore.getInitialState());
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
	useSubagentsStore.setState({ runsBySession: {} });
});

function option(name: RegExp) {
	return screen.getByRole("option", { name });
}

describe("早晨场景：导航数字 → 名册 → 历次工作 → 改岗位说明 → 名册刷新", () => {
	it("walks the researcher's morning path end to end", async () => {
		const bridge = morning();
		render(<Shell />);

		fireEvent.click(screen.getByRole("button", { name: "Bot，有 2 件事等你定" }));
		const roster = await screen.findByRole("listbox", { name: "Bot 名册" });
		await waitFor(() => expect(within(roster).getAllByRole("option")).toHaveLength(7));
		expect(within(roster).getByRole("group", { name: "自带的" })).toBeTruthy();
		expect(within(within(roster).getByRole("group", { name: "我建的" })).getAllByRole("option")).toHaveLength(
			1,
		);

		expect(option(/^文献/).textContent).toContain("正在工作");
		expect(option(/^审核/).textContent).toContain("上一次没做成");
		expect(option(/^基金申请助手/).textContent).toContain("有 1 件事等你定");
		expect(option(/^分析/).textContent).toContain("工作方案还没写好，暂不能派活");

		fireEvent.click(option(/^基金申请助手/));
		const history = await screen.findByRole("region", { name: "历次工作" });
		await waitFor(() => expect(within(history).getAllByRole("listitem").length).toBeGreaterThanOrEqual(2));
		const [latest, earlier] = within(history).getAllByRole("listitem");
		expect(latest?.textContent).toContain("正在工作");
		expect(earlier?.textContent).toContain("做完了");

		const editButton = screen.getByRole("button", { name: "修改" });
		fireEvent.click(editButton);
		const form = screen.getByRole("form", { name: "修改「基金申请助手」" });
		fireEvent.change(within(form).getByLabelText(/^岗位说明/), {
			target: { value: "整理研究基础与参考文献，写清出处。" },
		});
		const listCalls = bridge.listBots.mock.calls.length;
		await act(async () => {
			fireEvent.click(within(form).getByRole("button", { name: "保存" }));
		});

		expect(bridge.saveBot).toHaveBeenCalledWith(
			expect.objectContaining({ id: "bot-0123456789abcdef", prompt: "整理研究基础与参考文献，写清出处。" }),
		);
		await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
		expect(bridge.listBots.mock.calls.length).toBeGreaterThan(listCalls);
		await waitFor(() =>
			expect(screen.getByRole("article", { name: "基金申请助手" }).textContent).toContain(
				"整理研究基础与参考文献",
			),
		);
	});

	it("keeps the count out of the nav when nothing waits, and moves through the roster by keyboard", async () => {
		vi.stubGlobal(
			"pi",
			botsBridge([bot("main", { main: true }), bot("scout"), bot("review", { name: "审核" })]),
		);
		render(<Shell />);
		const entry = screen.getByRole("button", { name: "Bot" });
		expect(entry.textContent).toBe("Bot");
		fireEvent.click(entry);
		const roster = await screen.findByRole("listbox", { name: "Bot 名册" });
		await waitFor(() => expect(within(roster).getAllByRole("option")).toHaveLength(3));

		const [first, second] = within(roster).getAllByRole("option");
		expect(first?.tabIndex).toBe(0);
		expect(second?.tabIndex).toBe(-1);
		act(() => first?.focus());
		fireEvent.keyDown(first as HTMLElement, { key: "ArrowDown" });
		expect(document.activeElement).toBe(second);
		fireEvent.keyDown(second as HTMLElement, { key: "Enter" });
		await screen.findByRole("article", { name: "scout" });
		expect(second?.getAttribute("aria-selected")).toBe("true");
		fireEvent.keyDown(second as HTMLElement, { key: "End" });
		expect(document.activeElement?.textContent).toContain("审核");
	});
});
