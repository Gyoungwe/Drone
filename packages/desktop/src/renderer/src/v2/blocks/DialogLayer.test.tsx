// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextMenuStore } from "../../components/ui/ContextMenu";
import { useI18nStore } from "../../i18n";
import { askConfirm, useConfirmStore } from "../confirm-store";
import { DialogLayer } from "./DialogLayer";

vi.stubGlobal("React", React);

beforeEach(() => useI18nStore.setState({ language: "zh" }));
afterEach(() => {
	cleanup();
	useConfirmStore.getState().settle(false);
	useContextMenuStore.setState({ menu: null, prompt: null });
});

function ask() {
	let result: Promise<boolean> = Promise.resolve(false);
	act(() => {
		result = askConfirm({ title: "删除「草稿」？", body: "不可撤销。", confirmLabel: "删除", danger: true });
	});
	return result;
}

describe("V2 confirm dialog", () => {
	it("renders the request in the EditorialModal template with a destructive button instead of the system dialog", () => {
		render(<DialogLayer />);
		void ask();

		const dialog = screen.getByRole("alertdialog", { name: "删除「草稿」？" });
		expect(dialog.textContent).toContain("不可撤销。");
		expect(screen.getByRole("button", { name: "删除" }).className).toContain("em-btn-destructive");
		expect(dialog.textContent).toContain("不可逆");
		expect(dialog.getAttribute("data-tone")).toBe("err");
		expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
	});

	it("resolves true on confirm and false on cancel, Escape or clicking the scrim", async () => {
		render(<DialogLayer />);
		let result = ask();
		fireEvent.click(screen.getByRole("button", { name: "删除" }));
		await expect(result).resolves.toBe(true);

		result = ask();
		fireEvent.click(screen.getByRole("button", { name: "取消" }));
		await expect(result).resolves.toBe(false);

		result = ask();
		fireEvent.keyDown(document.body, { key: "Escape" });
		await expect(result).resolves.toBe(false);

		result = ask();
		fireEvent(screen.getByTestId("v2-dialog"), new Event("cancel", { cancelable: true }));
		await expect(result).resolves.toBe(false);
		expect(screen.queryByRole("alertdialog")).toBeNull();
	});

	it("a newer request cancels the one still pending", async () => {
		render(<DialogLayer />);
		const first = ask();
		void ask();
		await expect(first).resolves.toBe(false);
	});
});

describe("V2 text prompt", () => {
	it("prefills the value and submits the edited text in the same dialog style", () => {
		const onSubmit = vi.fn();
		render(<DialogLayer />);
		act(() =>
			useContextMenuStore
				.getState()
				.askText({ title: "重命名任务", initial: "旧名字", confirmLabel: "重命名", onSubmit }),
		);

		const input = screen.getByRole("textbox", { name: "重命名任务" });
		expect((input as HTMLInputElement).value).toBe("旧名字");
		fireEvent.change(input, { target: { value: "新名字" } });
		fireEvent.click(screen.getByRole("button", { name: "重命名" }));

		expect(onSubmit).toHaveBeenCalledWith("新名字");
		expect(screen.queryByRole("alertdialog")).toBeNull();
	});
});
