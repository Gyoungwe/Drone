// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorialModal } from "./EditorialModal";

const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");

function stubDialogShowModal(onShowModal: (dialog: HTMLDialogElement) => void) {
	Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
		configurable: true,
		writable: true,
		value(this: HTMLDialogElement) {
			this.setAttribute("open", "");
			onShowModal(this);
		},
	});
	Object.defineProperty(HTMLDialogElement.prototype, "close", {
		configurable: true,
		writable: true,
		value(this: HTMLDialogElement) {
			this.removeAttribute("open");
		},
	});
}

function restoreDialogPrototype() {
	if (originalShowModal) {
		Object.defineProperty(HTMLDialogElement.prototype, "showModal", originalShowModal);
	} else {
		Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
	}
	if (originalClose) {
		Object.defineProperty(HTMLDialogElement.prototype, "close", originalClose);
	} else {
		Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
	}
}

afterEach(() => {
	cleanup();
	restoreDialogPrototype();
	vi.unstubAllGlobals();
});

describe("EditorialModal [data-autofocus] with native showModal", () => {
	it("moves focus to [data-autofocus] button when showModal focuses the dialog element itself", () => {
		vi.stubGlobal("React", React);
		stubDialogShowModal((dialog) => {
			dialog.tabIndex = -1;
			dialog.focus();
		});

		render(
			<EditorialModal
				open
				title="登录"
				onClose={() => undefined}
				actions={[
					{ label: "取消", onClick: () => undefined },
					{ label: "确认登录", variant: "primary", autoFocus: true, onClick: () => undefined },
				]}
			>
				<p>请完成授权</p>
			</EditorialModal>,
		);

		expect(document.activeElement).toBe(screen.getByRole("button", { name: "确认登录" }));
	});

	it("moves focus to [data-autofocus] button when showModal focuses the first focusable element", () => {
		vi.stubGlobal("React", React);
		stubDialogShowModal((dialog) => {
			dialog.querySelector<HTMLElement>("button")?.focus();
		});

		render(
			<EditorialModal
				open
				title="登录"
				onClose={() => undefined}
				actions={[
					{ label: "取消", onClick: () => undefined },
					{ label: "继续", variant: "primary", autoFocus: true, onClick: () => undefined },
				]}
			>
				<p>请完成授权</p>
			</EditorialModal>,
		);

		expect(document.activeElement).toBe(screen.getByRole("button", { name: "继续" }));
	});
});

describe("EditorialModal fallback and body input focus with native showModal", () => {
	it("falls back to first focusable element when showModal focuses the dialog and no autoFocus action exists", () => {
		vi.stubGlobal("React", React);
		stubDialogShowModal((dialog) => {
			dialog.tabIndex = -1;
			dialog.focus();
		});

		render(
			<EditorialModal
				open
				title="提示"
				onClose={() => undefined}
				actions={[{ label: "知道了", onClick: () => undefined }]}
			>
				<p>内容</p>
			</EditorialModal>,
		);

		const dialog = screen.getByRole("dialog");
		expect(document.activeElement).not.toBe(dialog);
		expect(dialog.contains(document.activeElement)).toBe(true);
	});

	it("preserves focus on a child <input autoFocus /> inside the modal body", () => {
		vi.stubGlobal("React", React);
		stubDialogShowModal((dialog) => {
			dialog.tabIndex = -1;
			dialog.focus();
		});

		render(
			<EditorialModal
				open
				title="重命名"
				onClose={() => undefined}
				actions={[
					{ label: "取消", onClick: () => undefined },
					{ label: "保存", variant: "primary", autoFocus: true, onClick: () => undefined },
				]}
			>
				{/* biome-ignore lint/a11y/noAutofocus: regression test verifying React autoFocus on a modal body input is preserved */}
				<input aria-label="名称" autoFocus />
			</EditorialModal>,
		);

		expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "名称" }));
	});
});
