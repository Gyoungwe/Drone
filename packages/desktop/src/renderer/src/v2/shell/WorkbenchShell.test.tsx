// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchNav } from "../../components/workbench/WorkbenchNav";
import { useI18nStore } from "../../i18n";
import { SIDEBAR_COLLAPSE_KEY, SIDEBAR_WIDTH_KEY } from "../sidebar-prefs";
import { ResizableRail } from "./ResizableRail";
import {
	ConfirmHostProvider,
	DEFAULT_RIGHT_SIDE_WIDTH,
	RIGHT_SIDE_WIDTH_KEY,
	useConfirmHost,
	WorkbenchShell,
} from "./WorkbenchShell";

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

function createFakePointerEvent(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
	const ev = new MouseEvent(type, init);
	Object.defineProperty(ev, "pointerId", { value: init.pointerId ?? 1 });
	return ev;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	localStorage.removeItem(RIGHT_SIDE_WIDTH_KEY);
	localStorage.removeItem(SIDEBAR_WIDTH_KEY);
	localStorage.removeItem(SIDEBAR_COLLAPSE_KEY);
	observerState.callback = null;
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	vi.stubGlobal("PointerEvent", createFakePointerEvent);
	Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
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

	it("keeps the right panel coplanar (embedded) with a resizer even in narrow desktop widths", () => {
		Object.defineProperty(window, "innerWidth", { value: 900, configurable: true, writable: true });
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
		// Narrow desktop starts collapsed by default until user opens it
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();

		fireEvent.click(screen.getByTestId("v2-side-toggle"));
		const aside = screen.getByTestId("v2-shell-aside");
		expect(aside.dataset.mode).toBe("embedded");
		expect(aside.className).not.toContain("is-drawer");
		expect(screen.getByTestId("v2-side-resizer")).toBeTruthy();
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
});

function ConfirmHostProbe() {
	const host = useConfirmHost();
	return <span data-testid="host-probe">{host?.dataset.confirmHost ?? "none"}</span>;
}

describe("ConfirmHostProvider", () => {
	it("registers .v2-shell-main as the confirm host and clears it on unmount", () => {
		const { rerender } = render(
			<ConfirmHostProvider>
				<WorkbenchShell testId="shell-host">
					<div>主区</div>
				</WorkbenchShell>
				<ConfirmHostProbe />
			</ConfirmHostProvider>,
		);
		expect(screen.getByTestId("host-probe").textContent).toBe("true");

		rerender(
			<ConfirmHostProvider>
				<ConfirmHostProbe />
			</ConfirmHostProvider>,
		);
		expect(screen.getByTestId("host-probe").textContent).toBe("none");
	});
});

describe("WorkbenchShell & WorkbenchNav drag resize (T804a)", () => {
	it("omits .v2-shell-aside-head when sideHeader is undefined", () => {
		render(
			<WorkbenchShell testId="shell-headerless" side={<div data-testid="side-body">内容</div>}>
				<div>主区</div>
			</WorkbenchShell>,
		);
		const aside = screen.getByTestId("v2-shell-aside");
		expect(aside.querySelector(".v2-shell-aside-head")).toBeNull();
	});

	it("supports dragging and double-click resetting the right sidebar width with persistence", () => {
		render(
			<WorkbenchShell testId="shell-resize" side={<div data-testid="side-body">内容</div>}>
				<div>主区</div>
			</WorkbenchShell>,
		);
		const resizer = screen.getByTestId("v2-side-resizer");
		const aside = screen.getByTestId("v2-shell-aside");
		expect(aside.style.width).toBe(`${DEFAULT_RIGHT_SIDE_WIDTH}px`);

		// Drag left by 120px -> increases width from default (240) to 360
		const draggedWidth = DEFAULT_RIGHT_SIDE_WIDTH + 120;
		fireEvent.pointerDown(resizer, { button: 0, pointerId: 1, clientX: 800 });
		fireEvent.pointerMove(resizer, { pointerId: 1, clientX: 680 });
		fireEvent.pointerUp(resizer, { pointerId: 1, clientX: 680 });
		expect(aside.style.width).toBe(`${draggedWidth}px`);
		expect(localStorage.getItem(RIGHT_SIDE_WIDTH_KEY)).toBe(String(draggedWidth));

		// Double-click resets to default 240px
		fireEvent.doubleClick(resizer);
		expect(aside.style.width).toBe(`${DEFAULT_RIGHT_SIDE_WIDTH}px`);
		expect(localStorage.getItem(RIGHT_SIDE_WIDTH_KEY)).toBe(String(DEFAULT_RIGHT_SIDE_WIDTH));

		// Narrow desktop keeps the resizer available and clamps width to protect main pane (>=340px)
		act(() => {
			observerState.callback?.([{ contentRect: { width: 720 } }]);
		});
		expect(screen.getByTestId("v2-side-resizer")).toBeTruthy();
		expect(screen.getByTestId("v2-shell-aside").dataset.mode).toBe("embedded");
		expect(Number.parseInt(screen.getByTestId("v2-shell-aside").style.width, 10)).toBeLessThanOrEqual(316);
	});
});

describe("WorkbenchNav drag resize (T804a)", () => {
	it("supports dragging and double-click resetting the left WorkbenchNav width", () => {
		localStorage.setItem(SIDEBAR_COLLAPSE_KEY, "0");
		render(<WorkbenchNav sessions={<div>sessions</div>} account={<div>account</div>} />);
		const nav = screen.getByTestId("workbench-nav");
		const resizer = screen.getByTestId("v2-left-nav-resizer");
		expect(nav.style.inlineSize).toBe("248px");

		// Drag right by 60px -> 308px
		fireEvent.pointerDown(resizer, { button: 0, pointerId: 2, clientX: 248 });
		fireEvent.pointerMove(resizer, { pointerId: 2, clientX: 308 });
		fireEvent.pointerUp(resizer, { pointerId: 2, clientX: 308 });
		expect(nav.style.inlineSize).toBe("308px");
		expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("308");

		// Double-click resets to 248px
		fireEvent.doubleClick(resizer);
		expect(nav.style.inlineSize).toBe("248px");
		expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("248");
	});
});

describe("WorkbenchShell drag resize lifecycle guards", () => {
	it("settles dragging on window blur or mid-drag unmount and clamps out-of-range localStorage widths", () => {
		localStorage.setItem(RIGHT_SIDE_WIDTH_KEY, "99999");
		const { rerender } = render(
			<WorkbenchShell testId="shell-blur" sideOpen side={<div data-testid="side-body">内容</div>}>
				<div>主区</div>
			</WorkbenchShell>,
		);
		const aside = screen.getByTestId("v2-shell-aside");
		expect(Number.parseInt(aside.style.width, 10)).toBeLessThanOrEqual(720);

		const resizer = screen.getByTestId("v2-side-resizer");
		fireEvent.pointerDown(resizer, { button: 0, pointerId: 3, clientX: 800 });
		fireEvent.pointerMove(resizer, { pointerId: 3, clientX: 720 });
		expect(resizer.className).toContain("is-dragging");

		// Blur mid-drag clears dragging state and persists width
		act(() => {
			window.dispatchEvent(new Event("blur"));
		});
		expect(resizer.className).not.toContain("is-dragging");
		expect(localStorage.getItem(RIGHT_SIDE_WIDTH_KEY)).toBe(String(Number.parseInt(aside.style.width, 10)));

		// Unmounting resizer mid-drag resets dragging state cleanly when remounted
		fireEvent.pointerDown(resizer, { button: 0, pointerId: 4, clientX: 800 });
		expect(resizer.className).toContain("is-dragging");
		rerender(
			<WorkbenchShell testId="shell-blur" sideOpen={false} side={<div data-testid="side-body">内容</div>}>
				<div>主区</div>
			</WorkbenchShell>,
		);
		rerender(
			<WorkbenchShell testId="shell-blur" sideOpen side={<div data-testid="side-body">内容</div>}>
				<div>主区</div>
			</WorkbenchShell>,
		);
		expect(screen.getByTestId("v2-side-resizer").className).not.toContain("is-dragging");
	});
});

describe("ResizableRail (shared inner-rail template)", () => {
	const KEY = "drone.v2.rail.test";
	const renderRail = () =>
		render(
			<ResizableRail storageKey={KEY} defaultWidth={232} min={180} max={380} testId="v2-test-rail-resizer">
				<nav className="v2-bot-rail">左栏</nav>
			</ResizableRail>,
		);
	const railWidth = () =>
		(screen.getByTestId("v2-test-rail-resizer").parentElement as HTMLElement).style.getPropertyValue(
			"--v2-rail-w",
		);
	beforeEach(() => localStorage.removeItem(KEY));

	it("drags the right edge, clamps to range, persists, and double-click resets", () => {
		Object.defineProperty(window, "innerWidth", { value: 1500, configurable: true, writable: true });
		renderRail();
		const resizer = screen.getByTestId("v2-test-rail-resizer");
		expect(resizer.getAttribute("role")).toBe("separator");
		expect(railWidth()).toBe("232px");

		fireEvent.pointerDown(resizer, { button: 0, pointerId: 7, clientX: 232 });
		expect(resizer.className).toContain("is-dragging");
		fireEvent.pointerMove(resizer, { pointerId: 7, clientX: 300 });
		fireEvent.pointerUp(resizer, { pointerId: 7, clientX: 300 });
		expect(railWidth()).toBe("300px");
		expect(localStorage.getItem(KEY)).toBe("300");
		expect(resizer.className).not.toContain("is-dragging");

		fireEvent.pointerDown(resizer, { button: 0, pointerId: 8, clientX: 300 });
		fireEvent.pointerUp(resizer, { pointerId: 8, clientX: 900 });
		expect(localStorage.getItem(KEY)).toBe("380");

		// Narrowing window reclamps displayed width to 38% of viewport without clobbering preference
		act(() => {
			Object.defineProperty(window, "innerWidth", { value: 800, configurable: true, writable: true });
			window.dispatchEvent(new Event("resize"));
		});
		expect(railWidth()).toBe("304px");
		expect(localStorage.getItem(KEY)).toBe("380");

		fireEvent.doubleClick(resizer);
		expect(railWidth()).toBe("232px");
		expect(localStorage.getItem(KEY)).toBe("232");
	});

	it("nudges with arrow keys, restores a saved width and ignores invalid storage", () => {
		localStorage.setItem(KEY, "250");
		const { unmount } = renderRail();
		const resizer = screen.getByTestId("v2-test-rail-resizer");
		expect(railWidth()).toBe("250px");
		fireEvent.keyDown(resizer, { key: "ArrowRight" });
		expect(railWidth()).toBe("266px");
		fireEvent.keyDown(resizer, { key: "ArrowLeft" });
		fireEvent.keyDown(resizer, { key: "ArrowLeft" });
		expect(localStorage.getItem(KEY)).toBe("234");
		unmount();
		localStorage.setItem(KEY, "abc");
		renderRail();
		expect(railWidth()).toBe("232px");
	});
});

describe("Non-fullscreen coplanar three-column layout (T806a)", () => {
	it("preserves an open right panel across window resize and keeps it embedded with resizer", () => {
		const onChange = vi.fn();
		render(
			<WorkbenchShell testId="shell-controlled" sideOpen onSideOpenChange={onChange} side={<div>内容</div>}>
				<div>主区</div>
			</WorkbenchShell>,
		);
		expect(screen.getByTestId("v2-shell-aside")).toBeTruthy();
		act(() => observerState.callback?.([{ contentRect: { width: 880 } }]));
		expect(onChange).not.toHaveBeenCalled();
		const aside = screen.getByTestId("v2-shell-aside");
		expect(aside.dataset.mode).toBe("embedded");
		expect(aside.className).not.toContain("is-drawer");
		expect(screen.getByTestId("v2-side-resizer")).toBeTruthy();
		fireEvent.click(screen.getByTestId("v2-side-toggle"));
		expect(onChange).toHaveBeenCalledWith(false);
	});

	it("auto-collapses WorkbenchNav below 900px without altering localStorage and restores when widened", () => {
		localStorage.setItem(SIDEBAR_COLLAPSE_KEY, "0");
		render(<WorkbenchNav sessions={<div>sessions</div>} account={<div>account</div>} />);
		const nav = screen.getByTestId("workbench-nav");
		const resizeTo = (value: number) =>
			act(() => {
				Object.defineProperty(window, "innerWidth", { value, configurable: true, writable: true });
				window.dispatchEvent(new Event("resize"));
			});
		resizeTo(960);
		expect(nav.dataset.collapsed).toBe("false");
		resizeTo(860);
		expect(nav.dataset.collapsed).toBe("true");
		expect(localStorage.getItem(SIDEBAR_COLLAPSE_KEY)).toBe("0");
		fireEvent.click(screen.getByTestId("workbench-nav-collapse"));
		expect(nav.dataset.collapsed).toBe("false");
		resizeTo(1280);
		expect(nav.dataset.collapsed).toBe("false");
	});

	it("keeps a controlled right panel embedded on initial compact mount", () => {
		Object.defineProperty(window, "innerWidth", { value: 1100, configurable: true, writable: true });
		const widthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(852);
		const onChange = vi.fn();
		try {
			render(
				<WorkbenchShell
					testId="shell-compact-init"
					sideOpen
					onSideOpenChange={onChange}
					side={<div>预览</div>}
				>
					主区
				</WorkbenchShell>,
			);
			act(() => observerState.callback?.([{ contentRect: { width: 852 } }]));
			expect(screen.getByTestId("shell-compact-init").dataset.shellMode).toBe("compact");
			expect(onChange).not.toHaveBeenCalled();
			const aside = screen.getByTestId("v2-shell-aside");
			expect(aside.dataset.mode).toBe("embedded");
			expect(aside.className).not.toContain("is-drawer");
			expect(screen.getByTestId("v2-side-resizer")).toBeTruthy();
		} finally {
			widthSpy.mockRestore();
		}
	});
});
