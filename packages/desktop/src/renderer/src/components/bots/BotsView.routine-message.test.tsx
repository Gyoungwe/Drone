// @vitest-environment jsdom
import { CHANNEL_MESSAGE_MAX } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useProjectsStore } from "../../stores/projects";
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

// T671 acceptance 3 (界面) and 4: a recurring task's project and catch-up can be seen, changed, saved
// and read back, and an untouched save keeps them; the bot page sends a message through the host, an
// unconfirmed bot's message waits without any dialog, and over-long text is refused before sending.

const nightly = {
	name: "查计算进度",
	task: "看集群上的作业",
	frequency: "daily" as const,
	time: "22:00",
	enabled: true,
	project: "/work/rice-drought",
	catchUp: true,
};
const mine = bot("bot-1111111111111111", {
	name: "基金申请助手",
	source: "user",
	approval: "approved",
	avatar: "dragonfly",
	digest: "e".repeat(64),
	schedule: [nightly],
});
const pending = bot("bot-2222222222222222", {
	name: "读书会助手",
	source: "user",
	approval: "pending",
	state: "unapproved",
	digest: "f".repeat(64),
});

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null });
	useSettingsStore.setState({ modelPrefs: null });
	useBotsStore.setState(useBotsStore.getInitialState());
	useProjectsStore.setState({
		loaded: true,
		allSessions: [],
		addedProjects: ["/work/rice-drought", "/work/wheat-heat"],
	});
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

async function setup() {
	const bridge = botsBridge([bot("literature", { name: "文献" }), mine, pending]);
	vi.stubGlobal("pi", bridge);
	render(<BotsView />);
	await screen.findByRole("listbox", { name: "Bot 名册" });
	return bridge;
}
async function openBot(name: RegExp) {
	fireEvent.click(await screen.findByRole("option", { name }));
	return screen.findByRole("article");
}
async function editForm() {
	await openBot(/^基金申请助手/u);
	const trigger = await screen.findByRole("button", { name: "修改" });
	await waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
	fireEvent.click(trigger);
	return screen.getByRole("form", { name: "修改「基金申请助手」" });
}
const save = (form: HTMLElement) =>
	act(async () => {
		fireEvent.click(within(form).getByRole("button", { name: "保存" }));
	});

describe("定期任务：在哪个项目里做、错过时补做", () => {
	it("shows both fields, and an untouched save sends them back unchanged", async () => {
		const bridge = await setup();
		const form = await editForm();
		const row = within(form).getByRole("group", { name: "定期任务 1" });
		expect((within(row).getByLabelText("在哪个项目里做") as HTMLSelectElement).value).toBe(
			"/work/rice-drought",
		);
		expect(
			(within(row).getByRole("checkbox", { name: /错过时补做最近一次/u }) as HTMLInputElement).checked,
		).toBe(true);
		await save(form);
		expect(bridge.saveBot.mock.calls[0]?.[0].schedule).toEqual([nightly]);
	});

	it("changes and clears them; the saved values read back into the form", async () => {
		const bridge = await setup();
		let form = await editForm();
		let row = within(form).getByRole("group", { name: "定期任务 1" });
		fireEvent.change(within(row).getByLabelText("在哪个项目里做"), { target: { value: "/work/wheat-heat" } });
		fireEvent.click(within(row).getByRole("checkbox", { name: /错过时补做最近一次/u }));
		await save(form);
		expect(bridge.saveBot.mock.calls[0]?.[0].schedule).toEqual([
			{ ...nightly, project: "/work/wheat-heat", catchUp: false },
		]);
		form = await editForm();
		row = within(form).getByRole("group", { name: "定期任务 1" });
		expect((within(row).getByLabelText("在哪个项目里做") as HTMLSelectElement).value).toBe(
			"/work/wheat-heat",
		);
		fireEvent.change(within(row).getByLabelText("在哪个项目里做"), { target: { value: "" } });
		await save(form);
		const { project: _project, ...daily } = nightly;
		expect(bridge.saveBot.mock.calls[1]?.[0].schedule).toEqual([{ ...daily, catchUp: false }]);
	});

	it("keeps a project that is not in the list, and says so", async () => {
		await setup();
		useProjectsStore.setState({ addedProjects: ["/work/wheat-heat"] });
		const form = await editForm();
		const select = within(within(form).getByRole("group", { name: "定期任务 1" })).getByLabelText(
			"在哪个项目里做",
		) as HTMLSelectElement;
		expect(select.value).toBe("/work/rice-drought");
		expect(within(select).getByRole("option", { name: "rice-drought（不在项目列表里）" })).toBeTruthy();
	});
});

describe("发一条消息给它", () => {
	it("sends through the host and says it will start in the background", async () => {
		const bridge = await setup();
		const pane = await openBot(/^文献/u);
		const box = within(pane).getByRole("textbox", { name: "发一条消息给它" });
		fireEvent.change(box, { target: { value: "看看今天的新预印本" } });
		await act(async () => {
			fireEvent.click(within(pane).getByRole("button", { name: "发送" }));
		});
		expect(bridge.postChannelMessage).toHaveBeenCalledWith({
			botId: "literature",
			text: "看看今天的新预印本",
		});
		expect(within(pane).getByRole("status").textContent).toContain("已发出。它会在后台开始做");
		expect((box as HTMLTextAreaElement).value).toBe("");
	});

	it("to an unconfirmed bot: waits for confirmation, opens no dialog and keeps focus in the box", async () => {
		const bridge = await setup();
		const pane = await openBot(/^读书会助手/u);
		const box = within(pane).getByRole("textbox", { name: "发一条消息给它" });
		box.focus();
		fireEvent.change(box, { target: { value: "整理本周的申请材料" } });
		await act(async () => {
			fireEvent.click(within(pane).getByRole("button", { name: "发送" }));
		});
		box.focus();
		expect(bridge.postChannelMessage).toHaveBeenCalledWith({ botId: pending.id, text: "整理本周的申请材料" });
		expect(within(pane).getByRole("status").textContent).toContain("这件事会先排在「等你确认」里");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.queryByRole("alertdialog")).toBeNull();
		expect(bridge.approveBot).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(box);
	});

	it("refuses over-long text before sending, and explains the host's refusal in plain words", async () => {
		const bridge = await setup();
		const pane = await openBot(/^文献/u);
		const box = within(pane).getByRole("textbox", { name: "发一条消息给它" });
		const send = within(pane).getByRole("button", { name: "发送" });
		fireEvent.change(box, { target: { value: "长".repeat(CHANNEL_MESSAGE_MAX + 1) } });
		expect(send.hasAttribute("disabled")).toBe(true);
		expect(within(pane).getByText(`最多 ${CHANNEL_MESSAGE_MAX} 字。`)).toBeTruthy();
		// Control characters do not count: 4000 visible characters plus a bell is still allowed.
		fireEvent.change(box, { target: { value: `${"长".repeat(CHANNEL_MESSAGE_MAX)}\u0007` } });
		expect(send.hasAttribute("disabled")).toBe(false);
		fireEvent.change(box, { target: { value: "\u0007‮" } });
		expect(send.hasAttribute("disabled")).toBe(true);
		bridge.postChannelMessage.mockRejectedValueOnce(
			new Error(
				"Error invoking remote method 'dispatch:postChannelMessage': Error: channel-message-too-long: at most 4000 characters",
			),
		);
		fireEvent.change(box, { target: { value: "看看" } });
		await act(async () => {
			fireEvent.click(send);
		});
		expect(within(pane).getByRole("alert").textContent).toBe(`最多 ${CHANNEL_MESSAGE_MAX} 字。`);
	});

	it("the main bot has no message box", async () => {
		const bridge = botsBridge([bot("main", { name: "main", main: true })]);
		vi.stubGlobal("pi", bridge);
		render(<BotsView />);
		const pane = await openBot(/^main/u);
		expect(within(pane).queryByRole("textbox", { name: "发一条消息给它" })).toBeNull();
		expect(pane.textContent).toContain("主 bot 就是你和 Drone 的对话");
	});
});
