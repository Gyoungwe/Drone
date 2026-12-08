// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchNav } from "../../components/workbench/WorkbenchNav";
import { useI18nStore } from "../../i18n";
import { pushToast, useToastsStore } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { SIDEBAR_COLLAPSE_KEY } from "../sidebar-prefs";
import { RIGHT_SIDE_WIDTH_KEY, WorkbenchShell } from "./WorkbenchShell";

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	localStorage.removeItem(RIGHT_SIDE_WIDTH_KEY);
	localStorage.removeItem(SIDEBAR_COLLAPSE_KEY);
	Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true });
});

afterEach(() => {
	cleanup();
	useToastsStore.setState({ toasts: [] });
	vi.unstubAllGlobals();
});

describe("WorkbenchShell narrow-window mutual exclusion, headless shell & toast cleanup (T883-a)", () => {
	it("omits .v2-shell-head when header is undefined even with a right panel (UX-031)", () => {
		render(
			<WorkbenchShell testId="shell-no-head" side={<div data-testid="side-body">内容</div>}>
				<div>主区</div>
			</WorkbenchShell>,
		);
		const shell = screen.getByTestId("shell-no-head");
		expect(shell.className).toContain("is-headless");
		expect(shell.querySelector(".v2-shell-head")).toBeNull();
		expect(screen.getByTestId("v2-side-toggle")).toBeTruthy();
	});

	it("mutually collapses left WorkbenchNav and right panel in narrow desktop widths (UX-002)", async () => {
		Object.defineProperty(window, "innerWidth", { value: 960, configurable: true, writable: true });
		localStorage.setItem(SIDEBAR_COLLAPSE_KEY, "0");
		render(
			<>
				<WorkbenchNav sessions={<div>sessions</div>} account={<div>account</div>} />
				<WorkbenchShell
					testId="shell-mutual"
					defaultSideOpen={false}
					side={<div data-testid="side-body">内容</div>}
				>
					<div>主区</div>
				</WorkbenchShell>
			</>,
		);
		const nav = screen.getByTestId("workbench-nav");
		expect(nav.dataset.collapsed).toBe("false");
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();

		fireEvent.click(screen.getByTestId("v2-side-toggle"));
		expect(screen.getByTestId("v2-shell-aside").dataset.mode).toBe("embedded");
		expect(nav.dataset.collapsed).toBe("true");

		fireEvent.click(screen.getByTestId("workbench-nav-collapse"));
		expect(nav.dataset.collapsed).toBe("false");
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();
	});

	it("clears info toasts on view change while preserving error toasts (UX-001)", () => {
		useUiStore.setState({ view: "chat" });
		pushToast("info", "toast.extensionNotification", "Saved");
		pushToast("error", "toast.extensionNotification", "Crash");
		render(
			<WorkbenchShell testId="shell-toast-clear">
				<div>主区</div>
			</WorkbenchShell>,
		);
		act(() => {
			useUiStore.getState().setView("projects");
		});
		expect(useToastsStore.getState().toasts.map((t) => t.severity)).toEqual(["error"]);
	});
});

describe("WorkbenchShell controlled right panel vs expanded left nav (#186)", () => {
	it("collapses the expanded left nav when a controlled right panel opens without the toggle in narrow widths (#186)", () => {
		Object.defineProperty(window, "innerWidth", { value: 960, configurable: true, writable: true });
		localStorage.setItem(SIDEBAR_COLLAPSE_KEY, "0");
		const onSideOpenChange = vi.fn();
		render(
			<>
				<WorkbenchNav sessions={<div>sessions</div>} account={<div>account</div>} />
				<WorkbenchShell
					testId="shell-controlled"
					sideOpen
					onSideOpenChange={onSideOpenChange}
					side={<div>内容</div>}
				>
					<div>主区</div>
				</WorkbenchShell>
			</>,
		);
		expect(screen.getByTestId("workbench-nav").dataset.collapsed).toBe("true");
		expect(screen.getByTestId("v2-shell-aside")).toBeTruthy();
		expect(onSideOpenChange).not.toHaveBeenCalled();
	});

	it("keeps a controlled right panel open beside an expanded left nav on wide windows", () => {
		localStorage.setItem(SIDEBAR_COLLAPSE_KEY, "0");
		const onSideOpenChange = vi.fn();
		render(
			<>
				<WorkbenchNav sessions={<div>sessions</div>} account={<div>account</div>} />
				<WorkbenchShell
					testId="shell-wide"
					sideOpen
					onSideOpenChange={onSideOpenChange}
					side={<div>内容</div>}
				>
					<div>主区</div>
				</WorkbenchShell>
			</>,
		);
		expect(screen.getByTestId("workbench-nav").dataset.collapsed).toBe("false");
		expect(onSideOpenChange).not.toHaveBeenCalled();
	});
});
