// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { memoryBridge } from "./fixtures/memory-fixtures";
import { MemoryView } from "./MemoryView";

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

/** 弱化「被外部改过」这个提示的说法：评审证实它只是提示，界面不能替它背书。 */
const FORBIDDEN = [
	/未被改动/u,
	/未被修改/u,
	/没被改过/u,
	/已验证/u,
	/已核实/u,
	/可信/u,
	/防篡改/u,
	/unmodified/iu,
	/verified/iu,
	/tamper/iu,
];

async function mount(cwd: string | null = "/work/rice-drought") {
	const bridge = memoryBridge();
	vi.stubGlobal("pi", bridge);
	useSessionsStore.setState({ cwd });
	render(<MemoryView />);
	await screen.findByRole("region", { name: "所有项目通用" });
	return bridge;
}

const section = (name: string | RegExp) => screen.getByRole("region", { name });
const item = (scope: HTMLElement, title: string) => within(scope).getByRole("listitem", { name: title });

beforeEach(() => useI18nStore.setState({ language: "zh" }));
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("记忆页：读", () => {
	it("keeps the two layers apart and shows who kept each entry", async () => {
		await mount();
		const project = section("当前项目：rice-drought");
		const global = section("所有项目通用");
		expect(within(project).getAllByRole("listitem")).toHaveLength(5);
		expect(within(global).getAllByRole("listitem")).toHaveLength(2);

		const byBot = item(project, "批次效应不显著");
		await waitFor(() => expect(byBot.textContent).toContain("审核"));
		expect(within(byBot).getByTestId("bot-avatar").getAttribute("data-kind")).toBe("mantis");
		expect(item(project, "对照组 3 个样本").textContent).toContain("你");
		expect(item(project, "运行了差异表达").textContent).toContain("系统自动记录");
		expect(item(project, "参考注释第 110 版").textContent).toContain("早期记录，来源未知");
		expect(item(global, "写作风格").textContent).toContain("早期记录，来源未知");
		expect(item(global, "写作风格").textContent).toContain("没有记录时间");
	});

	it("tells facts from judgements, and marks early records as to be checked", async () => {
		await mount();
		const project = section(/^当前项目/u);
		expect(item(project, "批次效应不显著").textContent).toContain("判断");
		expect(item(project, "对照组 3 个样本").textContent).toContain("事实");
		expect(item(project, "参考注释第 110 版").textContent).toContain("没标类型 · 待核对");
	});

	it("filters by layer, author and kind, and the filters combine", async () => {
		await mount();
		const filters = screen.getByRole("group", { name: "筛选记忆" });
		fireEvent.change(within(filters).getByLabelText("哪一层"), { target: { value: "global" } });
		expect(screen.queryByRole("region", { name: /^当前项目/u })).toBeNull();
		expect(within(section("所有项目通用")).getAllByRole("listitem")).toHaveLength(2);

		fireEvent.change(within(filters).getByLabelText("哪一层"), { target: { value: "all" } });
		fireEvent.change(within(filters).getByLabelText("谁记的"), { target: { value: "user" } });
		expect(within(section(/^当前项目/u)).getAllByRole("listitem")).toHaveLength(1);
		expect(within(section("所有项目通用")).getAllByRole("listitem")).toHaveLength(1);

		fireEvent.change(within(filters).getByLabelText("类型"), { target: { value: "judgment" } });
		expect(within(section(/^当前项目/u)).queryAllByRole("listitem")).toHaveLength(0);
		expect(section(/^当前项目/u).textContent).toContain("没有符合筛选的条目。");

		fireEvent.change(within(filters).getByLabelText("谁记的"), { target: { value: "bot:review" } });
		expect(within(section(/^当前项目/u)).getAllByRole("listitem")).toHaveLength(1);
		const reviewer = within(within(filters).getByLabelText("谁记的")).getByRole("option", { name: "审核" });
		expect(reviewer).toBeTruthy();
	});

	it("shows only the shared layer, with the reason, when no project is open", async () => {
		const bridge = await mount(null);
		expect(bridge.memoryEntries).toHaveBeenCalledWith(null);
		expect(screen.queryByRole("region", { name: /^当前项目/u })).toBeNull();
		expect(screen.getByRole("note").textContent).toContain(
			"现在没有打开项目，所以只有「所有项目通用」这一层",
		);
		expect(screen.queryByRole("button", { name: "清空本项目记忆" })).toBeNull();
	});

	it("flags the entry changed outside Drone with the agreed sentence, and vouches for none", async () => {
		await mount();
		const project = section(/^当前项目/u);
		expect(item(project, "S5 已剔除").textContent).toContain("这条看起来在 Drone 之外被改过");
		expect(screen.getAllByText("这条看起来在 Drone 之外被改过")).toHaveLength(1);
		const page = screen.getByTestId("memory-view").textContent ?? "";
		for (const word of FORBIDDEN) expect(page).not.toMatch(word);
		useI18nStore.setState({ language: "en" });
		await screen.findByRole("region", { name: "Across all projects" });
		const english = screen.getByTestId("memory-view").textContent ?? "";
		expect(english).toContain("This entry looks like it was changed outside Drone");
		for (const word of FORBIDDEN) expect(english).not.toMatch(word);
	});
});
