// @vitest-environment jsdom
import type { TrustRequest } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { dialogStack } from "./dialog-stack";
import { EditorialModal } from "./EditorialModal";
import { EditorialSheet } from "./EditorialSheet";

vi.mock("../../i18n", () => ({
	useT: () => (key: string) => key,
}));

afterEach(() => {
	cleanup();
	dialogStack.reset();
});

function ModalSurface({ name, onClose }: { name: string; onClose?: () => void }) {
	return (
		<EditorialModal open title={name} testId={name} onClose={onClose}>
			<button type="button">{`${name}-a`}</button>
			<button type="button">{`${name}-b`}</button>
		</EditorialModal>
	);
}

it("shows only the top modal and hides lower ones from AT", () => {
	render(
		<>
			<ModalSurface name="ask" />
			<ModalSurface name="example" />
		</>,
	);
	expect(screen.getByTestId("ask").hidden).toBe(true);
	expect(screen.getByTestId("example").hidden).toBe(false);
	expect(screen.getByRole("dialog", { name: "example" })).toBeTruthy();
});

function StackedEscapeHarness({ closeAsk }: { closeAsk: () => void }) {
	const [example, setExample] = useState(true);
	return (
		<>
			<ModalSurface name="ask" onClose={closeAsk} />
			{example ? <ModalSurface name="example" onClose={() => setExample(false)} /> : null}
		</>
	);
}

it("Escape closes the top layer only, then the next one becomes active", () => {
	const closeAsk = vi.fn();
	render(<StackedEscapeHarness closeAsk={closeAsk} />);
	act(() => {
		fireEvent.keyDown(document, { key: "Escape" });
	});
	expect(screen.queryByTestId("example")).toBeNull();
	expect(closeAsk).not.toHaveBeenCalled();
	expect(screen.getByTestId("ask").hidden).toBe(false);
	act(() => {
		fireEvent.keyDown(document, { key: "Escape" });
	});
	expect(closeAsk).toHaveBeenCalledTimes(1);
});

it("a modal without onClose swallows Escape so layers below stay open", () => {
	const below = vi.fn();
	render(
		<>
			<ModalSurface name="ask" onClose={below} />
			<ModalSurface name="trust" />
		</>,
	);
	fireEvent.keyDown(document, { key: "Escape" });
	expect(below).not.toHaveBeenCalled();
});

function FocusRestoreHarness() {
	const [open, setOpen] = useState(false);
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				opener
			</button>
			{open ? <ModalSurface name="ask" onClose={() => setOpen(false)} /> : null}
		</>
	);
}

it("restores focus to the opener when the modal closes", () => {
	render(<FocusRestoreHarness />);
	const opener = screen.getByText("opener");
	opener.focus();
	fireEvent.click(opener);
	expect(screen.getByTestId("ask").contains(document.activeElement)).toBe(true);
	act(() => {
		fireEvent.keyDown(document, { key: "Escape" });
	});
	expect(document.activeElement).toBe(opener);
});

it("TrustDialog answers by option index and lands focus on the safe choice", async () => {
	const { TrustDialog } = await import("../session/TrustDialog");
	const onRespond = vi.fn();
	const request: TrustRequest = { id: "t", cwd: "C:\\p", options: [{ key: "trust" }, { key: "deny" }] };
	render(<TrustDialog requests={[request]} onRespond={onRespond} />);
	expect(document.activeElement?.textContent).toBe("trust.deny");
	fireEvent.click(screen.getByText("trust.trust"));
	expect(onRespond).toHaveBeenCalledWith("t", 0);
});

function NestedSheetModalHarness() {
	const [sheetOpen, setSheetOpen] = useState(true);
	const [modalOpen, setModalOpen] = useState(false);
	return (
		<EditorialSheet open={sheetOpen} onClose={() => setSheetOpen(false)} ariaLabel="设置" testId="sheet">
			<button type="button" onClick={() => setModalOpen(true)}>
				open-nested
			</button>
			<EditorialModal open={modalOpen} title="编辑模型" testId="nested" onClose={() => setModalOpen(false)}>
				<button type="button">nested-action</button>
			</EditorialModal>
		</EditorialSheet>
	);
}

it("EditorialSheet + nested EditorialModal follow LIFO Escape and restore focus to the sheet trigger", () => {
	render(<NestedSheetModalHarness />);
	const trigger = screen.getByText("open-nested");
	trigger.focus();
	fireEvent.click(trigger);
	expect(screen.getByTestId("nested")).toBeTruthy();

	act(() => {
		fireEvent.keyDown(document, { key: "Escape" });
	});
	expect(screen.queryByTestId("nested")).toBeNull();
	expect(screen.getByTestId("sheet")).toBeTruthy();
	expect(document.activeElement).toBe(trigger);

	act(() => {
		fireEvent.keyDown(document, { key: "Escape" });
	});
	expect(screen.queryByTestId("sheet")).toBeNull();
});

it("ignores stale close events while native dialog is still open and does not deadlock if onClose keeps modal open", async () => {
	const onClose = vi.fn();
	render(<ModalSurface name="retryable" onClose={onClose} />);
	const dialog = screen.getByTestId("retryable") as HTMLDialogElement;
	dialog.showModal = () => dialog.setAttribute("open", "");
	dialog.setAttribute("open", "");

	// Stale StrictMode close event arriving while dialog is still open must be ignored
	fireEvent(dialog, new Event("close"));
	expect(onClose).not.toHaveBeenCalled();

	// Same-gesture cancel + close deduplicates to a single onClose
	fireEvent(dialog, new Event("cancel", { cancelable: true }));
	dialog.removeAttribute("open");
	fireEvent(dialog, new Event("close"));
	expect(onClose).toHaveBeenCalledTimes(1);

	// After microtask, if modal stayed mounted (e.g. failed async cancel), user can still retry closing
	await Promise.resolve();
	fireEvent.keyDown(document, { key: "Escape" });
	expect(onClose).toHaveBeenCalledTimes(2);
});
