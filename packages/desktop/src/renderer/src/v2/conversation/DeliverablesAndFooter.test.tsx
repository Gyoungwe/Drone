// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { DeliverablesSection } from "./DeliverablesSection";
import { V2TurnFooter } from "./V2TurnFooter";

const clipboardWrite = vi.fn(async () => undefined);
const fileAction = vi.fn(async () => undefined);

beforeEach(() => {
	localStorage.clear();
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ activeSessionId: "s1", cwd: "/work/hcc" });
	clipboardWrite.mockClear();
	fileAction.mockClear();
	vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: clipboardWrite } });
	vi.stubGlobal("pi", {
		fileAction,
		onEvent: vi.fn(() => () => undefined),
		getContextUsage: vi.fn(async () => ({ tokens: 24_200, contextWindow: 1_000_000, percent: 2.4 })),
	});
});

afterEach(() => {
	localStorage.clear();
	cleanup();
	useUiStore.setState({ resourcePreview: null });
	vi.unstubAllGlobals();
});

describe("DeliverablesSection", () => {
	const files = [
		{ path: "/work/hcc/volcano_plot_v2.pdf", title: "volcano_plot_v2.pdf", description: "Nature 300 DPI" },
		{ path: "/work/hcc/deg.csv", title: "deg.csv", description: "312 DEGs" },
	];

	it("switches between card grid and hairline list, previews, opens externally, and opens all", () => {
		const openPreview = vi.fn();
		useUiStore.setState({ openResourcePreview: openPreview } as never);
		render(<DeliverablesSection files={files} sessionId="s1" />);

		expect(screen.getByText("本轮交付产物")).toBeTruthy();
		expect(screen.getByTestId("v2-deliverables").querySelector("[data-layout='grid']")).toBeTruthy();

		fireEvent.click(screen.getAllByRole("button", { name: "预览" })[0] as HTMLElement);
		expect(openPreview).toHaveBeenCalledWith(expect.objectContaining({ label: "volcano_plot_v2.pdf" }));

		fireEvent.click(screen.getByRole("button", { name: "全部打开" }));
		expect(fileAction).toHaveBeenCalledWith("reveal", "/work/hcc/volcano_plot_v2.pdf", "/work/hcc", null);

		fireEvent.click(screen.getByRole("button", { name: "清单" }));
		expect(screen.getByTestId("v2-deliverables").querySelector("[data-layout='list']")).toBeTruthy();

		fireEvent.click(screen.getAllByRole("button", { name: "打开" })[1] as HTMLElement);
		expect(fileAction).toHaveBeenCalledWith("openDefault", "/work/hcc/deg.csv", "/work/hcc", null);
	});
});

describe("V2TurnFooter", () => {
	it("shows context usage button, copies reply text, and cycles metric modes with persistence without percentages", async () => {
		const sampleUsage = {
			requests: 1,
			input: 495,
			output: 424,
			cacheRead: 11_392,
			cacheWrite: 0,
			total: 12_311,
			cacheComplete: true,
			cacheRate: 0.925,
			cost: 0.005,
		};
		const onOpenContext = vi.fn();
		const { unmount } = render(
			<V2TurnFooter
				running={false}
				timing={{ turnIndex: 0, startedAt: 1000, endedAt: 10_300 }}
				usage={sampleUsage}
				replyText="分析结论正文"
				onOpenContext={onOpenContext}
			/>,
		);

		const ctxBtn = await screen.findByRole("button", { name: "上下文 24.2k" });
		fireEvent.click(ctxBtn);
		expect(onOpenContext).toHaveBeenCalledOnce();

		fireEvent.click(screen.getByRole("button", { name: "复制正文" }));
		await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith("分析结论正文"));

		const toggle = screen.getByTestId("v2-turn-footer-metric-toggle");
		expect(toggle.dataset.metricMode).toBe("summary");
		expect(toggle.textContent).toContain("9s");
		expect(toggle.textContent).toContain("12.3k tok");
		expect(toggle.textContent).toContain("$0.005");
		expect(toggle.textContent).not.toContain("%");

		fireEvent.click(toggle);
		expect(toggle.dataset.metricMode).toBe("io");
		expect(localStorage.getItem("drone.v2.turnFooter.metricMode")).toBe("io");
		expect(toggle.textContent).toContain("入 495 · 出 424");
		expect(toggle.textContent).toContain("缓存 11.4k");
		expect(toggle.textContent).not.toContain("%");

		fireEvent.click(toggle);
		expect(toggle.dataset.metricMode).toBe("speed");
		expect(localStorage.getItem("drone.v2.turnFooter.metricMode")).toBe("speed");
		expect(toggle.textContent).toContain("9s");
		expect(toggle.textContent).toContain("46 tok/s");

		unmount();
		render(
			<V2TurnFooter
				running={false}
				timing={{ turnIndex: 0, startedAt: 1000, endedAt: 10_300 }}
				usage={sampleUsage}
				onOpenContext={onOpenContext}
			/>,
		);
		expect(screen.getByTestId("v2-turn-footer-metric-toggle").dataset.metricMode).toBe("speed");
	});
});

describe("V2TurnFooter icon actions", () => {
	it("renders unified Copy + Fork + Context toolbar actions with shared tooltips", async () => {
		render(
			<V2TurnFooter
				running={false}
				timing={{ turnIndex: 0, startedAt: 1000, endedAt: 3000 }}
				replyText="图表与表格摘要"
				forkEntryId="entry-42"
				forkMatchText="图表与表格摘要"
				onOpenContext={vi.fn()}
			/>,
		);

		const toolbar = screen.getByRole("toolbar", { name: "回合操作" });
		const buttons = Array.from(toolbar.querySelectorAll("button"));
		expect(buttons.map((b) => b.dataset.testid)).toEqual([
			"v2-turn-footer-copy",
			"v2-turn-footer-fork",
			"v2-turn-footer-context",
		]);

		const ctxBtn = await screen.findByRole("button", { name: "上下文 24.2k" });
		expect(ctxBtn.textContent?.trim()).toBe("");
		expect(ctxBtn.querySelector("svg")).toBeTruthy();
		expect(screen.getByRole("tooltip", { name: "上下文 24.2k" })).toBeTruthy();

		const forkBtn = screen.getByTestId("v2-turn-footer-fork");
		expect(forkBtn.getAttribute("aria-label")).toBe("从此处分叉");
		expect(forkBtn.querySelector("svg")).toBeTruthy();
		expect(screen.getByRole("tooltip", { name: "从此处分叉" })).toBeTruthy();

		const copyBtn = screen.getByTestId("v2-turn-footer-copy");
		expect(copyBtn.getAttribute("aria-label")).toBe("复制正文");
		expect(copyBtn.textContent?.trim()).toBe("");
		expect(copyBtn.querySelector("svg")).toBeTruthy();
		expect(screen.getByRole("tooltip", { name: "复制正文" })).toBeTruthy();

		fireEvent.click(copyBtn);
		await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith("图表与表格摘要"));
		await waitFor(() => expect(copyBtn.getAttribute("aria-label")).toBe("已复制"));
	});
});

describe("V2TurnFooter subscription fallback", () => {
	it("renders toggleable metrics for $0 subscription models and falls back to total tokens when output rate is unavailable", () => {
		const sampleUsage = {
			requests: 1,
			input: 495,
			output: 424,
			cacheRead: 11_392,
			cacheWrite: 0,
			total: 12_311,
			cacheComplete: true,
			cacheRate: 0.925,
			cost: 0.005,
		};
		render(
			<V2TurnFooter
				running={false}
				timing={{ turnIndex: 1, startedAt: 1000, endedAt: 4200 }}
				usage={{ ...sampleUsage, output: 0, cost: 0 }}
				onOpenContext={vi.fn()}
			/>,
		);

		const toggle = screen.getByTestId("v2-turn-footer-metric-toggle");
		expect(toggle.textContent).toContain("3s");
		expect(toggle.textContent).toContain("12.3k tok");
		expect(toggle.textContent).not.toContain("$");

		fireEvent.click(toggle); // io
		expect(toggle.textContent).toContain("入 495 · 出 0");

		fireEvent.click(toggle); // speed -> fallback to total tokens because output=0
		expect(toggle.textContent).toContain("3s");
		expect(toggle.textContent).toContain("12.3k tok");
	});
});
