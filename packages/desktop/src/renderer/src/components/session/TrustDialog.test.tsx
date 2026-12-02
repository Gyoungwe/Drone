// @vitest-environment jsdom
import type { TrustRequest } from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TrustDialog } from "./TrustDialog";

vi.mock("../../i18n", () => ({
	useT: () => (key: string, params?: Record<string, unknown>) =>
		params ? `${key}:${Object.values(params).join(",")}` : key,
}));
vi.stubGlobal("React", React);
afterEach(cleanup);

const request = (id: string): TrustRequest => ({
	id,
	cwd: "C:\\Projects\\DHX16",
	options: [{ key: "trust" }, { key: "deny" }],
});

it("renders nothing without a pending request", () => {
	render(<TrustDialog requests={[]} onRespond={vi.fn()} />);
	expect(screen.queryByTestId("trust-dialog")).toBeNull();
});

it("shows the folder in the warn-toned modal template with the safe choice first", () => {
	render(<TrustDialog requests={[request("a")]} onRespond={vi.fn()} />);
	const dialog = screen.getByTestId("trust-dialog");
	expect(dialog.getAttribute("data-tone")).toBe("warn");
	expect(dialog.textContent).toContain("C:\\Projects\\DHX16");
	const labels = screen.getAllByRole("button").map((b) => b.textContent);
	expect(labels).toEqual(["trust.deny", "trust.trust"]);
	expect(dialog.textContent).not.toContain("trust.queued");
});

it("must be answered: no close button, Escape does nothing, and choices respond with their option index", () => {
	const onRespond = vi.fn();
	render(<TrustDialog requests={[request("a")]} onRespond={onRespond} />);
	fireEvent.keyDown(document.body, { key: "Escape" });
	expect(screen.getByTestId("trust-dialog")).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "trust.trust" }));
	expect(onRespond).toHaveBeenCalledWith("a", 0);
});

it("tells the user how many trust requests are still queued", () => {
	render(<TrustDialog requests={[request("a"), request("b")]} onRespond={vi.fn()} />);
	expect(screen.getByTestId("trust-dialog").textContent).toContain("trust.queued:1");
});
