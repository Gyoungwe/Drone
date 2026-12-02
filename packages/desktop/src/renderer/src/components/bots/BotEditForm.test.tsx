// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { BotsView } from "./BotsView";
import { bot, botsBridge, EMPTY_PREFS } from "./fixtures/bot-fixtures";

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

const MODELS = [
	{ provider: "anthropic", id: "opus", label: "Opus", providerName: "Anthropic" },
	{ provider: "openai", id: "gpt", label: "GPT", providerName: "OpenAI" },
];
const mine = bot("bot-1111111111111111", {
	name: "基金申请助手",
	source: "user",
	approval: "approved",
	avatar: "dragonfly",
	digest: "e".repeat(64),
});

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: null, models: MODELS as never });
	useSettingsStore.setState({ modelPrefs: null });
	useBotsStore.setState(useBotsStore.getInitialState());
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

async function setup(roster = [bot("analysis", { name: "分析", avatar: "beetle" }), mine]) {
	const bridge = botsBridge(roster);
	vi.stubGlobal("pi", bridge);
	render(<BotsView />);
	const list = await screen.findByRole("listbox", { name: "Bot 名册" });
	await waitFor(() => expect(within(list).getAllByRole("option").length).toBe(roster.length));
	return bridge;
}
async function open(name: RegExp, button: string) {
	fireEvent.click(screen.getByRole("option", { name }));
	await screen.findByRole("article");
	const trigger = await screen.findByRole("button", { name: button });
	await waitFor(() => expect(trigger.hasAttribute("disabled")).toBe(false));
	fireEvent.click(trigger);
	return trigger;
}
const save = (form: HTMLElement) =>
	act(async () => {
		fireEvent.click(within(form).getByRole("button", { name: "保存" }));
	});

describe("bot form paths: new and edit", () => {
	it("creates a new bot with a picked look and no id (the host assigns one)", async () => {
		const bridge = await setup();
		fireEvent.click(screen.getByRole("button", { name: "新建 bot" }));
		const form = screen.getByRole("form", { name: "新建 bot" });
		expect(within(form).getByRole("button", { name: "保存" }).hasAttribute("disabled")).toBe(true);
		fireEvent.change(within(form).getByLabelText("名字"), { target: { value: "读书会助手" } });
		fireEvent.change(within(form).getByLabelText(/^岗位说明/), { target: { value: "每周整理读书会材料。" } });
		fireEvent.click(within(form).getByRole("radio", { name: "螳螂" }));
		fireEvent.click(within(form).getByRole("checkbox", { name: "检索文献" }));
		expect(within(form).getByRole("checkbox", { name: "检索文献" }).closest("label")?.title).toBe(
			"research_search_sources",
		);
		await save(form);
		const draft = bridge.saveBot.mock.calls[0]?.[0];
		expect(draft).not.toHaveProperty("id");
		expect(draft).toMatchObject({ name: "读书会助手", prompt: "每周整理读书会材料。", avatar: "mantis" });
		expect(draft?.tools).toContain("research_search_sources");
		await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
	});

	it("edits my own bot: id stays read-only, renaming says past work still matches, model goes to the per-name preference", async () => {
		const bridge = await setup();
		await open(/^基金申请助手/, "修改");
		const form = screen.getByRole("form", { name: "修改「基金申请助手」" });
		expect(form.textContent).toContain("编号：bot-1111111111111111（建好后不能改）");
		expect(within(form).queryByLabelText(/编号/)).toBeNull();
		fireEvent.change(within(form).getByLabelText("名字"), { target: { value: "基金助手" } });
		expect(form.textContent).toContain("改了名字，以前的工作记录仍然对得上（按编号认）。");
		fireEvent.change(within(form).getByLabelText("用哪个模型"), { target: { value: "openai/gpt" } });
		await save(form);
		expect(bridge.saveBot.mock.calls[0]?.[0]).toMatchObject({ id: mine.id, name: "基金助手" });
		expect(bridge.saveBot.mock.calls[0]?.[0]).not.toHaveProperty("model");
		expect(bridge.setSubagentModel).toHaveBeenCalledWith("基金助手", "openai/gpt");
		await waitFor(() =>
			expect(useSettingsStore.getState().modelPrefs?.subagentModels).toEqual({ 基金助手: "openai/gpt" }),
		);
	});

	it("renaming without touching the model keeps the preference (re-read under the new name, never cleared)", async () => {
		const bridge = await setup();
		await waitFor(() => expect(useSettingsStore.getState().modelPrefs).not.toBeNull());
		act(() =>
			useSettingsStore.setState({
				modelPrefs: {
					...EMPTY_PREFS,
					subagentModels: { 基金申请助手: "anthropic/opus" },
					subagentThinking: { 基金申请助手: "high" },
				},
			}),
		);
		await open(/^基金申请助手/, "修改");
		const form = screen.getByRole("form", { name: "修改「基金申请助手」" });
		expect((within(form).getByLabelText("用哪个模型") as HTMLSelectElement).value).toBe("anthropic/opus");
		expect((within(form).getByLabelText("思考强度") as HTMLSelectElement).value).toBe("high");
		bridge.getModelPrefs.mockResolvedValue({ ...EMPTY_PREFS, subagentModels: { 新名字: "anthropic/opus" } });
		fireEvent.change(within(form).getByLabelText("名字"), { target: { value: "新名字" } });
		await save(form);
		expect(bridge.setSubagentModel).not.toHaveBeenCalled();
		expect(bridge.setSubagentThinking).not.toHaveBeenCalled();
		await waitFor(() =>
			expect(useSettingsStore.getState().modelPrefs?.subagentModels).toEqual({ 新名字: "anthropic/opus" }),
		);
	});
});

describe("built-in, delete, old files and Esc", () => {
	it("built-in bots are read-only and can be copied as my own, which opens the edit form", async () => {
		const bridge = await setup();
		await open(/^分析/, "查看全部设定");
		const view = screen.getByRole("form", { name: "「分析」的设定" });
		expect(view.textContent).toContain("这是自带的 bot，不能直接改");
		expect((within(view).getByLabelText("名字") as HTMLInputElement).readOnly).toBe(true);
		expect((within(view).getByLabelText(/^岗位说明/) as HTMLTextAreaElement).readOnly).toBe(true);
		expect(within(view).queryByRole("button", { name: "保存" })).toBeNull();
		await act(async () => {
			fireEvent.click(within(view).getByRole("button", { name: "复制成我的" }));
		});
		expect(bridge.copyBuiltinBot).toHaveBeenCalledWith("analysis");
		const edit = await screen.findByRole("form", { name: "修改「分析」" });
		expect(within(edit).getByRole("button", { name: "保存" })).toBeTruthy();
	});

	it("deletes my copy of a built-in bot after confirming, saying the built-in version comes back", async () => {
		const copy = bot("review", {
			name: "审核",
			source: "user",
			overridesBuiltin: true,
			approval: "approved",
		});
		const bridge = await setup([copy]);
		await open(/^审核/, "修改");
		const form = screen.getByRole("form", { name: "修改「审核」" });
		fireEvent.click(within(form).getByRole("button", { name: "删除" }));
		const dialog = within(form).getByRole("alertdialog", { name: "删除「审核」？" });
		expect(dialog.textContent).toContain("删掉后会回到自带的版本。");
		await act(async () => {
			fireEvent.click(within(dialog).getByRole("button", { name: "确定删除" }));
		});
		expect(bridge.deleteBot).toHaveBeenCalledWith("review");
		await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
	});

	it("writes the roster id back when saving an old definition that had none", async () => {
		const legacy = bot("legacy-0123456789abcdef", { name: "旧助手", source: "user", approval: "approved" });
		const bridge = await setup([legacy]);
		await open(/^旧助手/, "修改");
		await save(screen.getByRole("form", { name: "修改「旧助手」" }));
		expect(bridge.saveBot.mock.calls[0]?.[0]).toMatchObject({ id: "legacy-0123456789abcdef" });
	});

	it("Esc cancels and gives focus back to the button that opened the form", async () => {
		await setup();
		const trigger = await open(/^基金申请助手/, "修改");
		const form = screen.getByRole("form", { name: "修改「基金申请助手」" });
		fireEvent.keyDown(within(form).getByLabelText("名字"), { key: "Escape" });
		expect(screen.queryByRole("form")).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});
});

describe("edit keeps every field", () => {
	it("an untouched edit sends back every field it read (nothing silently dropped)", async () => {
		const full = bot("bot-2222222222222222", {
			name: "全字段",
			description: "一句话说明",
			source: "user",
			approval: "approved",
			avatar: "ant",
			tools: ["read", "grep"],
			model: "anthropic/opus",
			memory: "global",
			playbooks: ["周报方案"],
			schedule: [{ name: "晨间", task: "看新文献", frequency: "daily", time: "08:00", enabled: true }],
		});
		const bridge = await setup([full]);
		await open(/^全字段/, "修改");
		await save(screen.getByRole("form", { name: "修改「全字段」" }));
		expect(bridge.saveBot.mock.calls[0]?.[0]).toEqual({
			id: full.id,
			name: "全字段",
			description: "一句话说明",
			prompt: "全字段 的岗位说明",
			tools: ["read", "grep"],
			model: "anthropic/opus",
			memory: "global",
			schedule: full.schedule,
			playbooks: ["周报方案"],
			avatar: "ant",
			enabled: true,
			memoryAccess: { global: "readwrite", project: "readwrite" },
			permission: "ask",
		});
	});
});

describe("thinking and unlisted methods", () => {
	it("writes the thinking level to the same per-name setting the settings page used", async () => {
		const bridge = await setup();
		await open(/^基金申请助手/, "修改");
		const form = screen.getByRole("form", { name: "修改「基金申请助手」" });
		const thinking = within(form).getByLabelText("思考强度") as HTMLSelectElement;
		expect(thinking.value).toBe("");
		expect(within(thinking).getByRole("option", { name: "继承主会话思考强度" })).toBeTruthy();
		fireEvent.change(thinking, { target: { value: "high" } });
		await save(form);
		expect(bridge.setSubagentThinking).toHaveBeenCalledWith("基金申请助手", "high");
		expect(bridge.setSubagentModel).not.toHaveBeenCalled();
		expect(bridge.saveBot.mock.calls[0]?.[0]).not.toHaveProperty("thinking");
		await waitFor(() =>
			expect(useSettingsStore.getState().modelPrefs?.subagentThinking).toEqual({ 基金申请助手: "high" }),
		);
	});

	it("calls tools outside Drone's own list neutrally and still shows their identifier", async () => {
		await setup([
			bot("bot-2222222222222222", { name: "试验", source: "user", tools: ["read", "reserch_typo"] }),
		]);
		await open(/^试验/, "修改");
		const box = screen.getByRole("checkbox", { name: /不在 Drone 自带清单里的方法/ });
		expect((box as HTMLInputElement).checked).toBe(true);
		expect(box.closest("label")?.textContent).toContain("reserch_typo");
		expect(screen.queryByRole("checkbox", { name: /插件/ })).toBeNull();
	});
});

describe("draft bots keep their mark", () => {
	it("a copied draft can be edited and saved, and stays a draft with no way to dispatch it", async () => {
		const draft = bot("analysis", { name: "分析", state: "draft", issues: [{ code: "draft" }] });
		const bridge = await setup([draft]);
		await open(/^分析/, "查看全部设定");
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "复制成我的" }));
		});
		const edit = await screen.findByRole("form", { name: "修改「分析」" });
		expect(within(edit).queryByRole("checkbox", { name: /草稿|派活/ })).toBeNull();
		fireEvent.change(within(edit).getByLabelText(/^岗位说明/), { target: { value: "改过的岗位说明" } });
		await save(edit);
		expect(bridge.saveBot.mock.calls[0]?.[0]).toMatchObject({ id: "analysis", prompt: "改过的岗位说明" });
		expect(bridge.saveBot.mock.calls[0]?.[0]).not.toHaveProperty("draft");
		await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
		const mine = within(screen.getByRole("group", { name: "我建的" })).getByRole("option", { name: /^分析/ });
		expect(mine.textContent).toContain("草稿：工作方案还没写好，暂不能派活");
		const article = await screen.findByRole("article", { name: "分析" });
		const labels = within(article)
			.getAllByRole("button")
			.map((button) => button.textContent ?? "");
		expect(labels.some((label) => /派|dispatch|run/iu.test(label))).toBe(false);
	});
});

describe("recurring tasks: fixed choices, add / change / remove", () => {
	it("saves daily, weekly and hourly entries with only the fields each needs", async () => {
		const bridge = await setup();
		await open(/^基金申请助手/, "修改");
		const form = screen.getByRole("form", { name: "修改「基金申请助手」" });
		const add = () => fireEvent.click(within(form).getByRole("button", { name: "添加定期任务" }));
		const row = (n: number) => within(form).getByRole("group", { name: `定期任务 ${n}` });
		const fill = (n: number, name: string, frequency: string) => {
			fireEvent.change(within(row(n)).getByLabelText("名称"), { target: { value: name } });
			fireEvent.change(within(row(n)).getByLabelText("要做的事"), { target: { value: `${name}的事` } });
			fireEvent.change(within(row(n)).getByLabelText("多久一次"), { target: { value: frequency } });
		};
		add();
		add();
		add();
		add();
		fill(1, "晨间", "daily");
		fill(2, "周报", "weekly");
		fireEvent.click(within(row(2)).getByRole("checkbox", { name: "周三" }));
		fill(3, "查进度", "hourly");
		fireEvent.change(within(row(3)).getByLabelText("间隔"), { target: { value: "6" } });
		fireEvent.change(within(row(3)).getByLabelText("从几点开始"), { target: { value: "07:00" } });
		fill(4, "多余", "daily");
		fireEvent.click(within(row(4)).getByRole("button", { name: "删除这项" }));
		fireEvent.click(within(row(1)).getByRole("checkbox", { name: "启用" }));
		await save(form);
		expect(bridge.saveBot.mock.calls[0]?.[0].schedule).toEqual([
			{ name: "晨间", task: "晨间的事", frequency: "daily", time: "08:00", enabled: false },
			{
				name: "周报",
				task: "周报的事",
				frequency: "weekly",
				time: "08:00",
				enabled: true,
				weekdays: ["mon", "wed"],
			},
			{
				name: "查进度",
				task: "查进度的事",
				frequency: "hourly",
				time: "07:00",
				enabled: true,
				everyHours: 6,
			},
		]);
	});
});

describe("bot connector picker boundaries", () => {
	it("keeps WebDAV read-only (follows Knowledge Base) so toggling it cannot escalate knowledge_submit", async () => {
		const readonlyKb = bot("bot-3333333333333333", {
			name: "只读知识助手",
			source: "user",
			approval: "approved",
			tools: ["knowledge_read"],
		});
		const bridge = await setup([readonlyKb]);
		await open(/^只读知识助手/, "修改");
		const form = screen.getByRole("form", { name: "修改「只读知识助手」" });
		const webdav = within(form).getByRole("switch", { name: "WebDAV 知识云同步" });
		expect(webdav.hasAttribute("disabled")).toBe(true);
		fireEvent.click(webdav);
		await save(form);
		expect(bridge.saveBot.mock.calls[0]?.[0].tools).toEqual(["knowledge_read"]);
	});
});
