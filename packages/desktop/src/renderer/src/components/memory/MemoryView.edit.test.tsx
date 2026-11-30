// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { memoryBridge, tooLargeRevision } from "./fixtures/memory-fixtures";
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

async function mount(prepare?: (bridge: ReturnType<typeof memoryBridge>) => void) {
	const bridge = memoryBridge();
	prepare?.(bridge);
	vi.stubGlobal("pi", bridge);
	useSessionsStore.setState({ cwd: "/work/rice-drought" });
	render(<MemoryView />);
	await screen.findByRole("region", { name: "所有项目通用" });
	return bridge;
}

const project = () => screen.getByRole("region", { name: /^当前项目/u });
const entry = (title: string) => within(project()).getByRole("listitem", { name: title });

async function editBody(title: string, body: string) {
	fireEvent.click(within(entry(title)).getByRole("button", { name: "改" }));
	const form = screen.getByRole("form", { name: `修改「${title}」` });
	fireEvent.change(within(form).getByLabelText("内容"), { target: { value: body } });
	await act(async () => {
		fireEvent.click(within(form).getByRole("button", { name: "保存" }));
	});
}

beforeEach(() => useI18nStore.setState({ language: "zh" }));
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("记忆页：改、删、撤销", () => {
	it("edits an entry, shows it in the list, and undoes back to the original", async () => {
		const bridge = await mount();
		await editBody("批次效应不显著", "批次效应是否显著，还需要复核。");
		expect(bridge.memoryEdit).toHaveBeenCalledWith(
			"/work/rice-drought",
			{ layer: "project", kind: "observation", id: 1 },
			expect.objectContaining({ body: "批次效应是否显著，还需要复核。", claim: "judgment" }),
		);
		await waitFor(() => expect(entry("批次效应不显著").textContent).toContain("还需要复核"));
		expect(entry("批次效应不显著").textContent).toContain("你改过");
		const status = screen.getByRole("status");
		expect(status.textContent).toContain("已改「批次效应不显著」。");
		await act(async () => {
			fireEvent.click(within(status).getByRole("button", { name: "撤销" }));
		});
		expect(bridge.memoryUndo).toHaveBeenCalledWith("/work/rice-drought", 1);
		await waitFor(() =>
			expect(entry("批次效应不显著").textContent).toContain("批次效应不显著，可以不校正。"),
		);
	});

	it("deletes an entry and brings it back with undo", async () => {
		const bridge = await mount();
		await act(async () => {
			fireEvent.click(within(entry("对照组 3 个样本")).getByRole("button", { name: "删" }));
		});
		await waitFor(() =>
			expect(within(project()).queryByRole("listitem", { name: "对照组 3 个样本" })).toBeNull(),
		);
		const status = screen.getByRole("status");
		expect(status.textContent).toContain("已删除「对照组 3 个样本」。");
		await act(async () => {
			fireEvent.click(within(status).getByRole("button", { name: "撤销" }));
		});
		expect(bridge.memoryUndo).toHaveBeenCalledWith("/work/rice-drought", 1);
		await waitFor(() => expect(entry("对照组 3 个样本")).toBeTruthy());
	});

	it("undoes one change at a time from the change history", async () => {
		const bridge = await mount();
		await editBody("批次效应不显著", "第一次改");
		await editBody("S5 已剔除", "第二次改");
		const history = screen.getByRole("region", { name: "改动记录" });
		const rows = within(history).getAllByRole("listitem");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain("你 · 改了 · S5 已剔除");
		expect(rows[1]?.textContent).toContain("你 · 改了 · 批次效应不显著");
		await act(async () => {
			fireEvent.click(within(rows[1] as HTMLElement).getByRole("button", { name: "撤销这次" }));
		});
		expect(bridge.memoryUndo).toHaveBeenCalledWith("/work/rice-drought", 1);
		await waitFor(() => expect(entry("批次效应不显著").textContent).toContain("可以不校正"));
		expect(entry("S5 已剔除").textContent).toContain("第二次改");
	});
});

describe("记忆页：不能撤销与出错", () => {
	it("disables undo for a change that cannot be undone and says why", async () => {
		await mount(tooLargeRevision);
		const history = screen.getByRole("region", { name: "改动记录" });
		const row = within(history).getByRole("listitem");
		const button = within(row).getByRole("button", { name: "撤销这次" }) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(row.textContent).toContain("改动前的内容太长，没有存下来，所以不能撤销。");
		expect(button.getAttribute("aria-describedby")).toBeTruthy();
	});

	it("a failed undo shows only the error, not the earlier success", async () => {
		const bridge = await mount();
		await act(async () => {
			fireEvent.click(within(entry("对照组 3 个样本")).getByRole("button", { name: "删" }));
		});
		await act(async () => {
			fireEvent.click(within(screen.getByRole("status")).getByRole("button", { name: "撤销" }));
		});
		await waitFor(() => expect(screen.getByRole("status").textContent).toContain("已撤销。"));
		bridge.memoryState.fail = "memory-changed-since: undo the later change first.";
		const history = screen.getByRole("region", { name: "改动记录" });
		await act(async () => {
			fireEvent.click(within(history).getAllByRole("button", { name: "撤销这次" })[0] as HTMLElement);
		});
		expect(screen.getByRole("alert").textContent).toBe("这条记忆之后又被改过，请先撤销更晚的那次改动。");
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("keeps hidden direction characters out of the notice and the author name", async () => {
		await mount((bridge) => {
			const first = bridge.memoryState.project[0];
			if (first) bridge.memoryState.project[0] = { ...first, title: "ab\u202Ecd\u200B", botId: "x\u202Ey" };
		});
		expect(screen.getByTestId("memory-view").textContent).not.toMatch(/[\u202E\u200B]/u);
		await act(async () => {
			fireEvent.click(within(project()).getAllByRole("button", { name: "删" })[0] as HTMLElement);
		});
		expect(screen.getByRole("status").textContent).toContain("已删除「abcd」。");
	});

	it("shows a readable reason, not the raw code, when the host refuses", async () => {
		const bridge = await mount();
		bridge.memoryState.fail =
			"memory-changed-since: the entry changed after this revision; undo the later change first.";
		await editBody("批次效应不显著", "改不动");
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toBe("这条记忆之后又被改过，请先撤销更晚的那次改动。");
		expect(alert.textContent).not.toMatch(/memory-|Error|invoking/u);
		expect(screen.getByRole("form", { name: "修改「批次效应不显著」" })).toBeTruthy();

		bridge.memoryState.fail = "something-odd: boom";
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "保存" }));
		});
		expect(screen.getByRole("alert").textContent).toBe("没成功，请刷新后再试一次。");
	});
});

describe("记忆页：清空本项目记忆", () => {
	it("asks first with the count and that it cannot be undone; Enter does not clear", async () => {
		const bridge = await mount();
		fireEvent.click(screen.getByRole("button", { name: "清空本项目记忆" }));
		const dialog = screen.getByRole("alertdialog", { name: "清空本项目的记忆？" });
		expect(dialog.textContent).toContain("会清空本项目的 5 条随手记录");
		expect(dialog.textContent).toContain("清空后不能撤销。");
		const confirm = within(dialog).getByRole("button", { name: "清空" });
		expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
		fireEvent.keyDown(dialog, { key: "Enter" });
		confirm.focus();
		const enter = fireEvent.keyDown(confirm, { key: "Enter" });
		expect(enter).toBe(false);
		fireEvent.keyDown(window, { key: "Enter" });
		expect(bridge.memoryClearProject).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(confirm);
		});
		expect(bridge.memoryClearProject).toHaveBeenCalledWith("/work/rice-drought", { confirm: true });
		await waitFor(() => expect(screen.getByRole("status").textContent).toContain("已清空 5 条。"));
		const history = screen.getByRole("region", { name: "改动记录" });
		expect(history.textContent).toContain("清空了本项目 5 条随手记录");
		expect(history.textContent).toContain("清空不能撤销。");
	});

	it("Esc cancels without clearing", async () => {
		const bridge = await mount();
		fireEvent.click(screen.getByRole("button", { name: "清空本项目记忆" }));
		fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
		expect(screen.queryByRole("alertdialog")).toBeNull();
		expect(bridge.memoryClearProject).not.toHaveBeenCalled();
	});
});
