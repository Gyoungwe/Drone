// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { ConfirmHostProvider, useConfirmHost, WorkbenchShell } from "./WorkbenchShell";

vi.stubGlobal("React", React);

const observerState = {
	callback: null as ((entries: Array<{ contentRect: { width: number } }>) => void) | null,
};

class FakeResizeObserver {
	constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
		observerState.callback = cb;
	}
	observe = vi.fn();
	disconnect = vi.fn();
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	observerState.callback = null;
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("WorkbenchShell", () => {
	it("embeds the right panel on wide screens and toggles via the unified top-right control slot", () => {
		render(
			<WorkbenchShell
				testId="shell"
				header={<span>标题</span>}
				sideHeader={<span>右栏</span>}
				side={<div data-testid="side-body">内容</div>}
			>
				<div data-testid="main-body">主区</div>
			</WorkbenchShell>,
		);

		expect(screen.getByTestId("shell").dataset.shellMode).toBe("wide");
		expect(screen.getByTestId("v2-shell-aside").dataset.mode).toBe("embedded");
		expect(screen.getByTestId("side-body")).toBeTruthy();

		// No redundant close button inside the right panel header
		expect(
			within(screen.getByTestId("v2-shell-aside")).queryByRole("button", { name: "收起边栏" }),
		).toBeNull();

		// Unified top-right toggle closes and reopens the right pane
		const slot = screen.getByTestId("v2-shell-top-right");
		const toggle = within(slot).getByTestId("v2-side-toggle");
		expect(toggle.textContent).toBe("");
		expect(toggle.getAttribute("aria-expanded")).toBe("true");

		fireEvent.click(toggle);
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();
		expect(toggle.getAttribute("aria-expanded")).toBe("false");

		fireEvent.click(toggle);
		expect(screen.getByTestId("v2-shell-aside")).toBeTruthy();
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
	});

	it("switches to an overlay drawer (without a scrim) when width drops below 1024px", () => {
		render(
			<WorkbenchShell
				testId="shell"
				header={<span>标题</span>}
				sideHeader={<span>右栏</span>}
				side={<div data-testid="side-body">内容</div>}
			>
				<div data-testid="main-body">主区</div>
			</WorkbenchShell>,
		);

		act(() => {
			observerState.callback?.([{ contentRect: { width: 840 } }]);
		});
		expect(screen.getByTestId("shell").dataset.shellMode).toBe("compact");
		// Narrow mode collapses by default
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();

		fireEvent.click(screen.getByTestId("v2-side-toggle"));
		expect(screen.getByTestId("v2-shell-aside").dataset.mode).toBe("drawer");
		expect(screen.getByTestId("side-body")).toBeTruthy();
	});

	it("renders a single unified rounded card when no right panel is provided", () => {
		render(
			<WorkbenchShell testId="shell-single">
				<div data-testid="only-main">主区</div>
			</WorkbenchShell>,
		);
		expect(screen.getByTestId("only-main")).toBeTruthy();
		expect(screen.queryByTestId("v2-side-toggle")).toBeNull();
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();
	});

	it("registers .v2-shell-main as the confirm host and clears it on unmount", () => {
		function HostProbe() {
			const host = useConfirmHost();
			return <span data-testid="host-probe">{host?.dataset.confirmHost ?? "none"}</span>;
		}
		const { rerender } = render(
			<ConfirmHostProvider>
				<WorkbenchShell testId="shell-host">
					<div>主区</div>
				</WorkbenchShell>
				<HostProbe />
			</ConfirmHostProvider>,
		);
		expect(screen.getByTestId("host-probe").textContent).toBe("true");

		rerender(
			<ConfirmHostProvider>
				<HostProbe />
			</ConfirmHostProvider>,
		);
		expect(screen.getByTestId("host-probe").textContent).toBe("none");
	});
});
