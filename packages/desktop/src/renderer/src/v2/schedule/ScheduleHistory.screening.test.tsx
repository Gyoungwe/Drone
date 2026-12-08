// @vitest-environment jsdom
import type { DispatchEvent } from "@drone/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { ScheduleHistory } from "./ScheduleHistory";
import { historyRows } from "./schedule-model";

const BASE_EVENT: Omit<DispatchEvent, "seq" | "kind" | "screening"> = {
	at: 1_700_000_100_000,
	taskId: "task-1",
	botId: "scout",
	botName: "Scout",
	source: "schedule",
	triggerId: "routine-1@1700000000000",
	goal: "每周文献追踪",
	routineName: "文献追踪",
	summary: "已完成追踪",
	project: null,
	decision: { score: null, threshold: null },
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
});

afterEach(() => {
	cleanup();
});

describe("ScheduleHistory — routine screening metadata", () => {
	it("renders model pass, skipped, and fallback screening rows cleanly", () => {
		const events: DispatchEvent[] = [
			{
				...BASE_EVENT,
				seq: 3,
				kind: "completed",
				taskId: "task-pass",
				verdict: "pass",
				screening: {
					source: "model",
					engine: "laya-local",
					score: 0.6,
					threshold: 0.4,
					confidence: 0.82,
					skipped: false,
				},
			},
			{
				...BASE_EVENT,
				seq: 2,
				kind: "skipped",
				taskId: null,
				reason: "routine-screening: low relevance",
				summary: undefined,
				screening: {
					source: "model",
					engine: "laya-local",
					score: 0.18,
					threshold: 0.4,
					confidence: 0.73,
					skipped: true,
				},
			},
			{
				...BASE_EVENT,
				seq: 1,
				kind: "completed",
				taskId: "task-fb",
				verdict: "pass",
				screening: {
					source: "fallback",
					engine: "hosted-jev",
					fallbackReason: "malformed",
				},
			},
		];

		const rows = historyRows(events);
		render(<ScheduleHistory rows={rows} bots={[]} now={1_700_000_200_000} onOpen={vi.fn()} />);

		const screenings = screen.getAllByTestId("v2-schedule-screening");
		expect(screenings).toHaveLength(3);
		expect(screenings[0]?.textContent).toContain("Laya 筛查 0.60 ≥ 0.40 · 放行");
		expect(screenings[0]?.textContent).toContain("置信度 82%");
		expect(screenings[1]?.textContent).toContain("Laya 筛查 0.18 < 0.40 · 已跳过");
		expect(screenings[1]?.textContent).toContain("置信度 73%");
		expect(screenings[2]?.textContent).toContain("Jev 筛查回退（响应异常）· 照常运行");
	});
});

const FALLBACK_LOCALIZATION_EVENTS: DispatchEvent[] = [
	{
		...BASE_EVENT,
		seq: 2,
		kind: "completed",
		taskId: "task-low-conf",
		verdict: "pass",
		screening: { source: "fallback", engine: "laya-local", fallbackReason: "low-confidence" },
	},
	{
		...BASE_EVENT,
		seq: 1,
		kind: "completed",
		taskId: "task-custom",
		verdict: "pass",
		screening: { source: "fallback", engine: "hosted-jev", fallbackReason: "custom-reason" },
	},
];

describe("ScheduleHistory — fallback reason localization", () => {
	it("localizes fallback reasons in zh/en and falls back safely for unknown codes", () => {
		const rows = historyRows(FALLBACK_LOCALIZATION_EVENTS);
		const { rerender } = render(
			<ScheduleHistory rows={rows} bots={[]} now={1_700_000_200_000} onOpen={vi.fn()} />,
		);
		let screenings = screen.getAllByTestId("v2-schedule-screening");
		expect(screenings[0]?.textContent).toContain("Laya 筛查回退（置信度不足）· 照常运行");
		expect(screenings[1]?.textContent).toContain("Jev 筛查回退（custom-reason）· 照常运行");

		useI18nStore.setState({ language: "en" });
		rerender(<ScheduleHistory rows={rows} bots={[]} now={1_700_000_200_000} onOpen={vi.fn()} />);
		screenings = screen.getAllByTestId("v2-schedule-screening");
		expect(screenings[0]?.textContent).toContain("Laya screening fallback (low confidence)");
		expect(screenings[1]?.textContent).toContain("Jev screening fallback (custom-reason)");
	});
});
