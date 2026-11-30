// @vitest-environment jsdom
import type { HandoffRecord } from "@drone/shared";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useHandoffAttentionStore } from "../../stores/handoff-attention";
import { useUiStore } from "../../stores/ui";
import { BotRunHistory } from "./BotRunHistory";
import { botsBridge, morningRoster, runRecord } from "./fixtures/bot-fixtures";
import {
	blockedWithQuestions,
	fileEvidence,
	handoff,
	handoffBridge,
	outputEvidence,
	report,
} from "./fixtures/handoff-fixtures";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: () => ({
			matches: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
});
vi.stubGlobal("React", React);

/** 五种情况各一次工作（新到旧），外加改过结论的一份与丢弃了意见的一份。 */
function cases(): HandoffRecord[] {
	const issue = report("issue", {
		summary: "有两处疑点。",
		findings: [
			{ summary: "S5 与 S6 的名字对不上", evidence: [fileEvidence("样本信息表 第 9 行", 9)] },
			{ summary: "计数矩阵少一列", evidence: [outputEvidence(true)] },
		],
	});
	const changedHistory = (["issue", "issue", "pass"] as const).map((verdict, index) => ({
		verdict,
		author: "bot" as const,
		summary: `第 ${index + 1} 次的摘要`,
		evidenceCount: 1,
		droppedFindings: 0,
		submittedAt: Date.UTC(2026, 10, 30, 2, index),
	}));
	return [
		handoff("h-pass", { report: report("pass", { summary: "结果表齐全。" }) }),
		handoff("h-issue", { report: issue }),
		blockedWithQuestions("h-blocked"),
		handoff("h-host", {
			report: report("blocked", {
				author: "host",
				hostReason: "no-report",
				summary: "The bot finished without submitting a handoff report.",
				evidence: [],
			}),
		}),
		handoff("h-running"),
		handoff("h-changed", {
			report: report("pass", { submissions: 3, summary: "第 3 次的摘要" }),
			history: changedHistory,
			verdictChanged: true,
			everFlagged: true,
		}),
		handoff("h-dropped", { report: report("issue", { droppedFindings: 2 }) }),
	];
}

function mount(records = cases()) {
	const runs = records.map((record) =>
		runRecord("analysis", {
			runId: record.runId,
			handoffId: record.handoffId,
			status: record.runId === "h-running" ? "running" : "done",
		}),
	);
	const bridge = { ...botsBridge(morningRoster(), { analysis: runs }), ...handoffBridge(records) };
	vi.stubGlobal("pi", bridge);
	render(<BotRunHistory botId="analysis" />);
	return bridge;
}

async function runItem(runId: string): Promise<HTMLElement> {
	await waitFor(() => expect(document.querySelector(`[data-run="${runId}"] [data-testid]`)).toBeTruthy());
	return document.querySelector(`[data-run="${runId}"]`) as HTMLElement;
}

function openCard(item: HTMLElement): HTMLElement {
	const toggle = within(item).queryByRole("button", { name: "看任务书与回报" });
	if (toggle) fireEvent.click(toggle);
	return within(item).getByRole("region", { name: "任务书与回报" });
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useHandoffAttentionStore.setState(useHandoffAttentionStore.getInitialState());
	localStorage.clear();
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("任务书卡：五种情况", () => {
	it("shows the brief with research wording and a passed report", async () => {
		mount();
		const item = await runItem("h-pass");
		expect(within(item).getByTestId("handoff-badges").textContent).toBe("通过");
		const card = openCard(item);
		for (const label of ["要回答", "用什么", "合格标准", "怎么核对", "要交回"])
			expect(within(card).getByText(label)).toBeTruthy();
		expect(card.textContent).toContain("只用已登记的第 3 版计数矩阵");
		expect(card.textContent).toContain("交办：main");
		expect(within(card).getByTestId("handoff-report").textContent).toContain("回报：通过");
	});

	it("lists every point raised with its own grounds, and marks a cut excerpt", async () => {
		mount();
		const card = openCard(await runItem("h-issue"));
		expect(within(card).getByTestId("handoff-report").textContent).toContain("回报：有疑点");
		const points = within(card).getByText("意见").nextElementSibling as HTMLElement;
		const [first, second] = within(points)
			.getAllByRole("listitem", { name: "" })
			.filter((li) => li.parentElement === points);
		expect(first?.textContent).toContain("S5 与 S6 的名字对不上");
		expect(first?.textContent).toContain("meta/samples.tsv");
		expect(second?.textContent).toContain("head -1 counts.tsv");
		expect(second?.textContent).toContain("节选已截断");
	});

	it("shows a stuck report with two questions, a waiting mark and the waiting card opened", async () => {
		mount();
		const item = await runItem("h-blocked");
		await waitFor(() => expect(within(item).getByTestId("handoff-badges").textContent).toBe("卡住了等你定"));
		const card = within(item).getByRole("region", { name: "任务书与回报" });
		const asks = within(card).getByRole("region", { name: "等你定" });
		expect(within(asks).getAllByRole("listitem")).toHaveLength(2);
		expect(asks.textContent).toContain("是把名字改成一致后纳入");
	});

	it("marks a host-written report as not the bot's conclusion, worded from the reason code", async () => {
		mount();
		const item = await runItem("h-host");
		expect(within(item).getByTestId("handoff-badges").textContent).toBe("Drone 代记");
		const card = openCard(item);
		const note = within(card).getByTestId("handoff-host-note");
		expect(note.textContent).toContain("这不是 bot 的结论");
		expect(note.textContent).toContain("这次工作结束了，但它没有交回报");
		expect(card.textContent).not.toContain("The bot finished without submitting");
		expect(card.textContent).not.toContain("卡住了");
		expect(within(card).queryByTestId("handoff-report")).toBeNull();
	});

	it("says it is still working when no report came back yet", async () => {
		mount();
		const item = await runItem("h-running").catch(
			() => document.querySelector('[data-run="h-running"]') as HTMLElement,
		);
		const card = openCard(item);
		await waitFor(() => expect(card.textContent).toContain("正在工作，还没交回报。"));
	});
});

describe("任务书卡：改过结论、没被采纳的意见、打开依据", () => {
	it("marks a changed conclusion and lists all three hand-ins", async () => {
		mount();
		const item = await runItem("h-changed");
		expect(within(item).getByTestId("handoff-badges").textContent).toBe("通过结论改过");
		const card = openCard(item);
		expect(card.textContent).toContain("提交过 3 次");
		fireEvent.click(within(card).getByRole("button", { name: "看历次提交" }));
		const entries = within(card).getAllByText(/^第 \d 次 · /u);
		expect(entries).toHaveLength(3);
		expect(card.textContent).toContain("第 1 次的摘要");
		expect(card.textContent).toMatch(/第 1 次 · .*有疑点[\s\S]*第 3 次 · .*通过/u);
	});

	it("never shows the host's English line in the list of hand-ins", async () => {
		const english = "The run was interrupted before a handoff report was submitted.";
		const history = [
			{
				verdict: "blocked" as const,
				author: "host" as const,
				hostReason: "run-interrupted" as const,
				summary: english,
				evidenceCount: 0,
				droppedFindings: 0,
				submittedAt: 1,
			},
			{
				verdict: "issue" as const,
				author: "bot" as const,
				summary: "bot 后来交的",
				evidenceCount: 1,
				droppedFindings: 0,
				submittedAt: 2,
			},
		];
		mount([
			handoff("h-mixed", { report: report("issue", { submissions: 2 }), history, verdictChanged: true }),
		]);
		const card = openCard(await runItem("h-mixed"));
		fireEvent.click(within(card).getByRole("button", { name: "看历次提交" }));
		expect(card.textContent).toContain("Drone 意外退出，这次工作中断了");
		expect(card.textContent).toContain("bot 后来交的");
		expect(card.textContent).not.toContain(english);
	});

	it("counts the points dropped for lack of grounds", async () => {
		mount();
		const card = openCard(await runItem("h-dropped"));
		expect(card.textContent).toContain("有 2 条意见因为没有依据没被采纳。");
	});

	it("opens a file ground in the resource preview, relative to the project", async () => {
		mount();
		const open = vi.fn();
		useUiStore.setState({ openResourcePreview: open });
		const card = openCard(await runItem("h-pass"));
		fireEvent.click(within(card).getByRole("button", { name: "meta/samples.tsv" }));
		expect(open).toHaveBeenCalledWith({
			href: "meta/samples.tsv",
			cwd: "/work/rice-drought",
			label: "meta/samples.tsv",
			confineToCwd: true,
		});
		expect(card.textContent).toContain("表格第 7 行");
	});
});
