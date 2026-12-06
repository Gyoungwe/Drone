// @vitest-environment jsdom
import type { TrustRequest } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React, { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { dialogStack } from "./dialog-stack";
import { EditorialModal } from "./EditorialModal";

vi.mock("../../i18n", () => ({
	useT: () => (key: string) => key,
}));
vi.stubGlobal("React", React);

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

it("Escape closes the top layer only, then the next one becomes active", () => {
	const closeAsk = vi.fn();
	function Harness() {
		const [example, setExample] = useState(true);
		return (
			<>
				<ModalSurface name="ask" onClose={closeAsk} />
				{example ? <ModalSurface name="example" onClose={() => setExample(false)} /> : null}
			</>
		);
	}
	render(<Harness />);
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

it("restores focus to the opener when the modal closes", () => {
	function Harness() {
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
	render(<Harness />);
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
