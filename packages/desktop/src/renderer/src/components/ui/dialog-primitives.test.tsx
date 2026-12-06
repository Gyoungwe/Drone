// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { V2Button } from "../../v2/primitives";
import { EditorialModal } from "./EditorialModal";
import { PromptCard, PromptDetailBox, PromptKbd } from "./PromptCard";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("EditorialModal & PromptCard unified primitives", () => {
	it("EditorialModal renders at body so a masked or clipped ancestor cannot cut it off", () => {
		vi.stubGlobal("React", React);
		render(
			<div data-testid="masked-scroller" style={{ overflow: "hidden" }}>
				<EditorialModal open title="勾选启用项" onClose={() => undefined}>
					<p>列表</p>
				</EditorialModal>
			</div>,
		);

		const dialog = screen.getByRole("dialog");
		expect(dialog.tagName).toBe("DIALOG");
		expect(dialog.getAttribute("closedby")).toBe("any");
		expect(dialog.parentElement).toBe(document.body);
		expect(screen.getByTestId("masked-scroller").contains(dialog)).toBe(false);
	});

	it("EditorialModal renders unified header/footer, closes on Esc, and blocks Enter when blockEnter is set", () => {
		vi.stubGlobal("React", React);
		const onClose = vi.fn();
		const onConfirm = vi.fn();
		render(
			<EditorialModal
				open
				title="确认移除"
				tone="err"
				role="alertdialog"
				blockEnter
				onClose={onClose}
				footer={
					<>
						<V2Button size="sm" variant="secondary" onClick={onClose}>
							取消
							<PromptKbd>Esc</PromptKbd>
						</V2Button>
						<V2Button size="sm" variant="destructive" onClick={onConfirm}>
							移除
						</V2Button>
					</>
				}
			>
				<p>此操作无法撤销。</p>
			</EditorialModal>,
		);

		const dialog = screen.getByRole("alertdialog");
		expect(dialog.getAttribute("data-tone")).toBe("err");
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
				footer={<V2Button variant="primary">确认</V2Button>}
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

describe("EditorialModal template contract", () => {
	it("renders actions as 32px template buttons with the ESC hint on the left", () => {
		vi.stubGlobal("React", React);
		const onSave = vi.fn();
		render(
			<EditorialModal
				open
				title="保存设置"
				onClose={() => undefined}
				actions={[
					{ label: "取消", onClick: () => undefined },
					{ label: "删除", variant: "destructive", onClick: () => undefined },
					{ label: "保存", variant: "primary", onClick: onSave },
				]}
			>
				<p>正文</p>
			</EditorialModal>,
		);
		const classes = screen.getAllByRole("button").map((b) => [b.textContent, b.className]);
		expect(classes).toContainEqual(["保存", "em-btn em-btn-primary"]);
		expect(classes).toContainEqual(["删除", "em-btn em-btn-destructive"]);
		fireEvent.click(screen.getByRole("button", { name: "保存" }));
		expect(onSave).toHaveBeenCalledOnce();
		expect(document.querySelector(".em-hint")?.textContent).toBeTruthy();
	});

	it("without onClose there is no close button, no ESC hint, and Escape does not close", () => {
		vi.stubGlobal("React", React);
		render(
			<EditorialModal open title="必须作答" actions={[{ label: "好", onClick: () => undefined }]}>
				<p>正文</p>
			</EditorialModal>,
		);
		expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["好"]);
		expect(document.querySelector(".em-hint")).toBeNull();
		fireEvent.keyDown(document, { key: "Escape" });
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("renders nothing when closed", () => {
		render(
			<EditorialModal open={false} title="隐藏">
				<p>正文</p>
			</EditorialModal>,
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});
