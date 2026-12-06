// @vitest-environment jsdom
import {
	buildChatRows,
	emptyTranscript,
	groupProcessRows,
	type ProcessSegment,
	type RouteHint,
} from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		value: vi.fn().mockImplementation(() => ({
			matches: false,
			media: "",
			onchange: null,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			dispatchEvent: vi.fn(),
		})),
	});
});

import { MessageItem } from "../../components/chat/MessageItem";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useJevSettingsFocus } from "../settings/jev-focus-store";
import { JevRouteNote } from "./JevRouteNote";
import { ProcessBlock } from "./ProcessBlock";
import { deriveRun } from "./process-model";

vi.stubGlobal("React", React);

const jevRoute: RouteHint = {
	domains: ["single-cell-omics", "unknown-custom-domain"],
	source: "jev",
	confidence: 0.84,
	named: [],
	text: "本轮按单细胞与转录组子域解锁相关技能，建议结合分析专科角色排查批次效应。",
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({ open: false, category: "appearance" });
	useJevSettingsFocus.setState({ pendingSeq: 0 });
});

afterEach(() => {
	cleanup();
});

describe("JevRouteNote", () => {
	it("renders matched domain labels, confidence, expandable hint text, and opens Jev settings", () => {
		const openWithSpy = vi.spyOn(useSettingsStore.getState(), "openWith").mockImplementation(() => undefined);
		render(<JevRouteNote route={jevRoute} />);

		const note = screen.getByTestId("v2-jev-route-note");
		expect(note.textContent).toContain("Jev 科研路由");
		expect(note.textContent).toContain("单细胞与转录组 · unknown-custom-domain");
		expect(note.textContent).toContain("84%");
		expect(screen.queryByTestId("v2-jev-route-detail")).toBeNull();

		fireEvent.click(screen.getByTestId("v2-jev-route-toggle"));
		expect(screen.getByTestId("v2-jev-route-detail").textContent).toContain("批次效应");

		fireEvent.click(screen.getByTestId("v2-jev-route-settings-btn"));
		expect(useJevSettingsFocus.getState().pendingSeq).toBe(1);
		expect(openWithSpy).toHaveBeenCalledWith("models");
		openWithSpy.mockRestore();
	});
});

describe("JevRouteNote — ProcessBlock integration", () => {
	it("no longer renders a standalone card in MessageItem; routes into ProcessBlock row 1 with expandable detail & settings action", () => {
		const openWithSpy = vi.spyOn(useSettingsStore.getState(), "openWith").mockImplementation(() => undefined);
		const msg = {
			kind: "assistant" as const,
			id: "route-hint-1",
			text: "",
			thinking: "",
			tools: [],
			timestamp: 1,
			route: { ...jevRoute, named: ["scRNA-seq"] },
		};
		const { unmount } = render(<MessageItem message={msg} />);
		expect(screen.queryByTestId("v2-jev-route-note")).toBeNull();
		unmount();

		const grouped = groupProcessRows(
			buildChatRows({ ...emptyTranscript(), messages: [msg], agentActive: true }, "s1", 10),
		);
		const seg = grouped.find((r): r is ProcessSegment => r.kind === "process");
		expect(seg).toBeTruthy();
		if (!seg) return;
		const derived = deriveRun({ ...seg, working: true });
		render(<ProcessBlock run={derived} />);

		expect(screen.queryByTestId("v2-jev-route-note")).toBeNull();
		const steps = screen.getAllByTestId("v2-process-step");
		expect(steps[0]?.dataset.kind).toBe("jev");
		expect(steps[0]?.textContent).toContain("Jev");
		expect(steps[0]?.textContent).toContain("路由至「单细胞与转录组 · unknown-custom-domain」");
		expect(steps[0]?.textContent).toContain("推荐 scRNA-seq 技能");
		expect(steps[0]?.textContent).toContain("84%");

		fireEvent.click(steps[0]?.querySelector("button.v2-step-head") as HTMLElement);
		expect(screen.getByTestId("v2-jev-step-detail").textContent).toContain("批次效应");
		fireEvent.click(screen.getByTestId("v2-jev-step-settings-btn"));
		expect(useJevSettingsFocus.getState().pendingSeq).toBe(1);
		expect(openWithSpy).toHaveBeenCalledWith("models");
		openWithSpy.mockRestore();
	});

	it("renders route.text as escaped plain text without injecting HTML", () => {
		const xssRoute: RouteHint = {
			...jevRoute,
			text: '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>',
		};
		render(<JevRouteNote route={xssRoute} />);
		fireEvent.click(screen.getByTestId("v2-jev-route-toggle"));
		const detail = screen.getByTestId("v2-jev-route-detail");
		expect(detail.textContent).toBe(xssRoute.text);
		expect(detail.querySelector("img, script")).toBeNull();
	});
});

describe("JevRouteNote — first-turn recall & live agent steps", () => {
	it("renders first-turn memory/knowledge recall and live agent recall/knowledge steps inside ProcessBlock", () => {
		const grouped = groupProcessRows(
			buildChatRows(
				{
					...emptyTranscript(),
					agentActive: true,
					messages: [
						{
							kind: "assistant",
							id: "jev-1",
							text: "",
							thinking: "",
							tools: [],
							timestamp: 1,
							route: { ...jevRoute, domains: ["single-cell-omics"], named: ["scRNA-seq"] },
						},
						{
							kind: "assistant",
							id: "rec-1",
							text: "",
							thinking: "",
							tools: [],
							timestamp: 2,
							contextRecall: {
								durableCount: 7,
								observationCount: 2,
								knowledgeCount: 2,
								memoryTitles: ["绘图口径", "修改 plot.R"],
								knowledgeItems: [{ path: "tximport-release-vignette", title: "tximport 指南" }],
							},
						},
						{
							kind: "assistant",
							id: "work-1",
							text: "",
							thinking: "",
							tools: [
								{
									key: "t1",
									id: "t1",
									name: "knowledge_read",
									args: '{"path":"tximport-release-vignette"}',
									output: "",
									state: "running",
								},
							],
							timestamp: 3,
						},
					],
				},
				"s1",
				10,
			),
		);
		const seg = grouped.find((r): r is ProcessSegment => r.kind === "process");
		expect(seg).toBeTruthy();
		if (!seg) return;
		render(<ProcessBlock run={deriveRun({ ...seg, working: true })} />);
		const steps = screen.getAllByTestId("v2-process-step");
		expect(steps.map((el) => el.dataset.kind)).toEqual(["jev", "memory", "knowledge", "knowledge"]);
		expect(steps[0]?.textContent).toContain("路由至「单细胞与转录组」 · 推荐 scRNA-seq 技能");
		expect(steps[1]?.textContent).toContain("已召回 9 条记忆（项目 7 · 观察 2）");
		expect(steps[2]?.textContent).toContain("关联 2 篇知识库笔记");
		expect(steps[3]?.textContent).toContain("正在精读知识库笔记");
		expect(steps[3]?.textContent).toContain("[[tximport-release-vignette]]");

		fireEvent.click(steps[1]?.querySelector("button.v2-step-head") as HTMLElement);
		expect(steps[1]?.textContent).toContain("• 绘图口径");
		fireEvent.click(steps[2]?.querySelector("button.v2-step-head") as HTMLElement);
		expect(steps[2]?.textContent).toContain("[[tximport-release-vignette]] tximport 指南");
	});
});
