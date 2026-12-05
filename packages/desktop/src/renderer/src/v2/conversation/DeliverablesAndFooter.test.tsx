// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { DeliverablesSection } from "./DeliverablesSection";
import { V2TurnFooter } from "./V2TurnFooter";

vi.stubGlobal("React", React);

const clipboardWrite = vi.fn(async () => undefined);
const fileAction = vi.fn(async () => undefined);

beforeEach(() => {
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
	cleanup();
	useUiStore.setState({ resourcePreview: null });
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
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

		fireEvent.click(screen.getByRole("tab", { name: "清单" }));
		expect(screen.getByTestId("v2-deliverables").querySelector("[data-layout='list']")).toBeTruthy();

		fireEvent.click(screen.getAllByRole("button", { name: "打开" })[1] as HTMLElement);
		expect(fileAction).toHaveBeenCalledWith("openDefault", "/work/hcc/deg.csv", "/work/hcc", null);
	});
});

describe("V2TurnFooter", () => {
	it("shows context usage button, copies reply text, and displays duration and cost without any percentage", async () => {
		const onOpenContext = vi.fn();
		render(
			<V2TurnFooter
				running={false}
				timing={{ turnIndex: 0, startedAt: 1000, endedAt: 10_300 }}
				usage={{
					requests: 1,
					input: 495,
					output: 424,
					cacheRead: 11_392,
					cacheWrite: 0,
					total: 12_311,
					cacheComplete: true,
					cacheRate: 0.925,
					cost: 0.005,
				}}
				replyText="分析结论正文"
				onOpenContext={onOpenContext}
			/>,
		);

		const ctxBtn = await screen.findByRole("button", { name: "上下文 24.2k" });
		fireEvent.click(ctxBtn);
		expect(onOpenContext).toHaveBeenCalledOnce();

		fireEvent.click(screen.getByRole("button", { name: "复制正文" }));
		await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith("分析结论正文"));

		const footer = screen.getByTestId("v2-turn-footer");
		expect(footer.textContent).toContain("9s");
		expect(footer.textContent).not.toContain("缓存命中");
		expect(footer.textContent).not.toContain("%");
		expect(footer.textContent).toContain("$0.005");
	});
});
