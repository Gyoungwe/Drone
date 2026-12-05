// @vitest-environment jsdom
import type { ItemRecord } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenuView } from "../../components/ui/ContextMenu";
import { useI18nStore } from "../../i18n";
import { useItemsStore } from "../../stores/items";
import { HomeBlock } from "../blocks/HomeBlock";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { NeedsYouDecisionCard } from "./MobileDecisionCard";
import { useMobileNavStore } from "./use-mobile-layout";

vi.stubGlobal("React", React);
vi.mock("../blocks/ResearchComposer", () => ({ ResearchComposer: () => <div data-testid="composer" /> }));

const mocks = vi.hoisted(() => ({
	listItems: vi.fn(),
	listWaits: vi.fn(),
	answerItem: vi.fn(),
	onItemsChanged: vi.fn(() => () => undefined),
}));

vi.mock("../../api", () => ({ getPi: () => mocks }));

const LONG_TEXT =
	"这是一段超过一百二十个字的生物信息学实验背景详细说明，涵盖多批次单细胞转录组测序数据质控、线粒体比例阈值筛选、Harmony 批次校正效果评估、差异表达基因统计检验以及下游通路富集分析与图表导出要求，确保在移动端与桌面端默认两行折叠并在点击展开全文后完整可读。";

const LONG_ITEM: ItemRecord = {
	id: "item-long-1",
	projectId: "/work/sc-rna",
	title: "确认单细胞批次校正与差异表达筛选方案",
	description: LONG_TEXT,
	doneMeans: LONG_TEXT,
	status: "needs_you",
	asks: [
		{
			id: "ask-long",
			question: LONG_TEXT,
			options: [
				"采用默认 Harmony + padj < 0.05 且 |log2FC| >= 1.0 并自动生成火山图与热图",
				"改用 scVI 校正并放宽至 FDR < 0.10 重新跑完整富集流水线",
			],
			recommended: 0,
		},
	],
	comments: [],
	linkedSessions: ["sess-long"],
	linkedRuns: [],
	linkedHandoffs: [],
	linkedArtifacts: [],
	version: 1,
	createdAt: "2026-12-05T08:00:00.000Z",
	updatedAt: "2026-12-05T08:10:00.000Z",
};

beforeEach(() => {
	vi.clearAllMocks();
	useI18nStore.setState({ language: "zh" });
	useMobileLinkPrefs.setState({ enabled: true, accessMode: "collaborate" });
	useMobileNavStore.setState({ tab: "chat", hubSection: "projects", forcedPreview: true, drawerOpen: false });
	useItemsStore.setState({
		items: [],
		waits: [],
		needsYouCount: 0,
		loading: false,
		loaded: false,
		error: null,
		answeringId: null,
	});
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
	mocks.listItems.mockResolvedValue([LONG_ITEM]);
	mocks.listWaits.mockResolvedValue([]);
});

afterEach(() => {
	cleanup();
	useMobileNavStore.setState({ forcedPreview: false });
	vi.restoreAllMocks();
});

describe("Mobile HomeBlock & ClampableText", () => {
	it("renders compact mobile items strip on HomeBlock and navigates to inbox tab on click", async () => {
		render(<HomeBlock />);

		const strip = await screen.findByTestId("v2-mobile-home-items-strip");
		expect(strip.textContent).toContain("等你定 · 1 项待拍板");
		expect(screen.queryByTestId("v2-items-panel")).toBeNull();

		fireEvent.click(screen.getByTestId("v2-mobile-home-items-goto"));
		await waitFor(() => {
			expect(useMobileNavStore.getState().tab).toBe("inbox");
		});
	});

	it("clamps long description/doneMeans/question in MobileDecisionCard and toggles expand/collapse", () => {
		render(
			<NeedsYouDecisionCard
				item={LONG_ITEM}
				busy={false}
				readonly={false}
				onAnswer={vi.fn().mockResolvedValue(true)}
			/>,
		);

		const desc = screen.getByTestId("v2-mobile-card-desc");
		const toggle = screen.getByTestId("v2-mobile-card-desc-toggle");
		expect(desc.getAttribute("data-clamped")).toBe("true");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.textContent).toBe("展开全文");

		fireEvent.click(toggle);
		expect(desc.getAttribute("data-clamped")).toBe("false");
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(toggle.textContent).toBe("收起");

		fireEvent.click(toggle);
		expect(desc.getAttribute("data-clamped")).toBe("true");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
	});

	it("uses view-only CTA label in MobileHomeItemsStrip when mobile accessMode is readonly", async () => {
		useMobileLinkPrefs.setState({ enabled: true, accessMode: "readonly" });
		render(<HomeBlock />);

		const btn = await screen.findByTestId("v2-mobile-home-items-goto");
		expect(btn.textContent).toBe("查看 →");
		expect(btn.textContent).not.toContain("拍板");
	});
});

function makeRect(width: number, height: number): DOMRect {
	return { left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON: () => ({}) };
}

describe("ContextMenu upward flip submenu recalculation", () => {
	it("recalculates ContextMenu upward flip when groups grow at the same anchor", () => {
		let menuHeight = 140;
		const protoSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
			this: HTMLElement,
		) {
			return this.dataset.testid === "context-menu" ? makeRect(260, menuHeight) : makeRect(0, 0);
		});
		Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
		Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });

		const group1 = [[{ id: "a", label: "Mode A", onSelect: vi.fn() }]];
		const group2 = [
			[
				{ id: "b1", label: "Allowed 1", onSelect: vi.fn() },
				{ id: "b2", label: "Allowed 2", onSelect: vi.fn() },
				{ id: "b3", label: "Allowed 3", onSelect: vi.fn() },
			],
		];

		const { rerender } = render(
			<ContextMenuView x={40} y={760} anchorTop={720} groups={group1} onClose={vi.fn()} />,
		);
		expect(screen.getByTestId("context-menu").style.top).toBe("572px");

		menuHeight = 280;
		rerender(<ContextMenuView x={40} y={760} anchorTop={720} groups={group2} onClose={vi.fn()} />);
		expect(screen.getByTestId("context-menu").style.top).toBe("432px");
		protoSpy.mockRestore();
	});
});
