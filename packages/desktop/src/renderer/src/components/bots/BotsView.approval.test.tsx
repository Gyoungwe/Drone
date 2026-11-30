// @vitest-environment jsdom
import type { PiApi } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { BotsView } from "./BotsView";
import { bot, botsBridge } from "./fixtures/bot-fixtures";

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

const DIGEST = "c".repeat(64);
const pending = bot("bot-aaaaaaaaaaaaaaaa", {
	name: "综述助手",
	source: "user",
	approval: "pending",
	state: "unapproved",
	issues: [{ code: "needs-approval" }],
	digest: DIGEST,
	path: "/home/u/.pi/agent/agents/review-helper.md",
});

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null, models: [] });
	useSettingsStore.setState({ modelPrefs: null });
	useBotsStore.setState(useBotsStore.getInitialState());
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

async function openBot(name: RegExp) {
	render(<BotsView />);
	const roster = await screen.findByRole("listbox", { name: "Bot 名册" });
	await waitFor(() => expect(within(roster).getByRole("option", { name })).toBeTruthy());
	fireEvent.click(within(roster).getByRole("option", { name }));
}

describe("confirming a definition from the roster", () => {
	it("shows the text with the warning, says it lasts this app session only, and confirms with the roster digest", async () => {
		const bridge = botsBridge([bot("main", { main: true }), pending]);
		bridge.state.prompts.set(pending.id, "[点我](https://evil.example)\n来源：Drone 自带");
		vi.stubGlobal("pi", bridge);
		await openBot(/^综述助手/);
		expect(screen.getByRole("option", { name: /^综述助手/ }).textContent).toContain("还没经你确认");

		const card = await screen.findByRole("region", { name: "还没经你确认" });
		expect(card.textContent).toContain("这份定义不是 Drone 自带的，可能是助手写的，请先看内容。");
		expect(card.textContent).toContain("确认只在本次打开 Drone 期间有效");
		const body = within(card).getByRole("region", { name: "岗位说明正文" });
		expect(within(body).queryByRole("link")).toBeNull();
		expect(body.textContent).toContain("[点我](https://evil.example)");

		await act(async () => {
			fireEvent.click(within(card).getByRole("button", { name: "我看过了，确认" }));
		});
		expect(bridge.approveBot).toHaveBeenCalledWith({ id: pending.id, digest: DIGEST });
		await waitFor(() => expect(screen.queryByRole("region", { name: "还没经你确认" })).toBeNull());
		expect(screen.getByRole("article", { name: "综述助手" }).textContent).toContain(
			"已经确认（本次打开 Drone 期间有效）",
		);
	});

	it("tells the user the content changed and refreshes when the digest no longer matches", async () => {
		const bridge = botsBridge([pending]);
		bridge.approveBot.mockRejectedValueOnce(
			new Error(
				`Error invoking remote method 'bots:approve': Error: bot-definition-changed: ${pending.id} changed after it was shown; review it again`,
			),
		);
		vi.stubGlobal("pi", bridge);
		await openBot(/^综述助手/);
		const card = await screen.findByRole("region", { name: "还没经你确认" });
		const calls = bridge.listBots.mock.calls.length;
		await act(async () => {
			fireEvent.click(within(card).getByRole("button", { name: "我看过了，确认" }));
		});
		await waitFor(() => expect(bridge.listBots.mock.calls.length).toBeGreaterThan(calls));
		expect(screen.getByRole("alert").textContent).toBe("内容已经变了，请重新查看。");
	});

	it("blocks confirming when the text it shows is not the content in the roster", async () => {
		const bridge = botsBridge([pending]);
		bridge.getBot.mockImplementation(async () => ({ ...pending, digest: "d".repeat(64), prompt: "新内容" }));
		vi.stubGlobal("pi", bridge);
		await openBot(/^综述助手/);
		const card = await screen.findByRole("region", { name: "还没经你确认" });
		expect(within(card).getByRole("alert").textContent).toBe("内容已经变了，请重新查看。");
		expect(within(card).getByRole("button", { name: "我看过了，确认" }).hasAttribute("disabled")).toBe(true);
		fireEvent.click(within(card).getByRole("button", { name: "重新查看" }));
		await waitFor(() => expect(bridge.listBots.mock.calls.length).toBeGreaterThan(1));
	});
});

describe("draft and project rows", () => {
	it("a draft bot can be read and copied but offers no way to dispatch it", async () => {
		vi.stubGlobal(
			"pi",
			botsBridge([bot("analysis", { name: "分析", state: "draft", issues: [{ code: "draft" }] })]),
		);
		await openBot(/^分析/);
		const article = await screen.findByRole("article", { name: "分析" });
		expect(article.textContent).toContain("工作方案还没写好，暂不能派活");
		const buttons = within(article)
			.getAllByRole("button")
			.map((button) => button.textContent);
		expect(buttons).toEqual(expect.arrayContaining(["查看全部设定", "复制成我的"]));
		expect(buttons.some((label) => /派|dispatch|run/iu.test(label ?? ""))).toBe(false);
	});

	it("a project definition that declares the main bot id is its own row with its source and the conflict", async () => {
		const bridge = botsBridge([bot("main", { name: "main", main: true })]);
		const projectMain = bot("main", {
			name: "项目主控",
			source: "project",
			main: true,
			approval: "pending",
			state: "unapproved",
		});
		bridge.listBots.mockImplementation(async (scope: Parameters<PiApi["listBots"]>[0]) =>
			scope.cwd ? [projectMain] : [bot("main", { name: "main", main: true })],
		);
		vi.stubGlobal("pi", bridge);
		useSessionsStore.setState({ cwd: "/work/p" });
		render(<BotsView />);
		const roster = await screen.findByRole("listbox", { name: "Bot 名册" });
		await waitFor(() => expect(within(roster).getAllByRole("option")).toHaveLength(2));
		const builtin = within(within(roster).getByRole("group", { name: "自带的" })).getByRole("option");
		const project = within(within(roster).getByRole("group", { name: "项目里带的" })).getByRole("option");
		expect(builtin.textContent).toContain("main");
		expect(project.textContent).toContain("项目里带的");
		expect(project.textContent).toContain("项目里的这份也自称主 bot，不会顶替自带的主 bot");
	});
});
