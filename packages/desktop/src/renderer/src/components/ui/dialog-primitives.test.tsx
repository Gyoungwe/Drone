// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "./Button";
import { ModalDialog } from "./ModalDialog";
import { PromptCard, PromptDetailBox, PromptKbd } from "./PromptCard";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("ModalDialog & PromptCard unified primitives", () => {
	it("ModalDialog renders at body so a masked or clipped ancestor cannot cut it off", () => {
		vi.stubGlobal("React", React);
		render(
			<div data-testid="masked-scroller" style={{ overflow: "hidden" }}>
				<ModalDialog title="勾选启用项" onClose={() => undefined}>
					<p>列表</p>
				</ModalDialog>
			</div>,
		);

		const backdrop = screen.getByRole("dialog").parentElement;
		expect(backdrop?.parentElement).toBe(document.body);
		expect(screen.getByTestId("masked-scroller").contains(screen.getByRole("dialog"))).toBe(false);
	});

	it("ModalDialog renders unified header/footer, closes on Esc, and blocks Enter when blockEnter is set", () => {
		vi.stubGlobal("React", React);
		const onClose = vi.fn();
		const onConfirm = vi.fn();
		render(
			<ModalDialog
				title="确认移除"
				tone="danger"
				role="alertdialog"
				blockEnter
				onClose={onClose}
				footer={
					<>
						<Button size="sm" variant="secondary" onClick={onClose}>
							取消
							<PromptKbd>Esc</PromptKbd>
						</Button>
						<Button size="sm" variant="danger" onClick={onConfirm}>
							移除
						</Button>
					</>
				}
			>
				<p>此操作无法撤销。</p>
			</ModalDialog>,
		);

		const dialog = screen.getByRole("alertdialog");
		expect(dialog.getAttribute("data-tone")).toBe("danger");
		const enterHandled = fireEvent.keyDown(dialog, { key: "Enter" });
		expect(enterHandled).toBe(false);
		expect(onConfirm).not.toHaveBeenCalled();

		fireEvent.keyDown(document, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("PromptCard renders tone bar, detail box, error alert, and footer actions", () => {
		vi.stubGlobal("React", React);
		render(
			<PromptCard
				tone="warn"
				role="dialog"
				title="运行命令"
				error="网络超时"
				footer={<Button variant="primary">确认</Button>}
			>
				<PromptDetailBox>Rscript run.R</PromptDetailBox>
			</PromptCard>,
		);
		const card = screen.getByRole("dialog");
		expect(card.getAttribute("data-prompt-tone")).toBe("warn");
		expect(screen.getByText("Rscript run.R")).toBeTruthy();
		expect(screen.getByRole("alert").textContent).toBe("网络超时");
	});
});
