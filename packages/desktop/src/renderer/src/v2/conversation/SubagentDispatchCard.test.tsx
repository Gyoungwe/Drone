// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { initI18n } from "../../i18n";
import { ActiveSubagentsPill } from "./ActiveSubagentsPill";
import {
	extractChainNodesFromRuns,
	groupChainNodesByBot,
	mergeSubagentRunsByRunId,
} from "./chain-trajectory";
import { summarizeSubagentOutput } from "./process-model";
import { SubagentRunsStrip } from "./SubagentRunPreview";
import "./conversation.css";

beforeAll(async () => {
	await initI18n();
});

afterEach(() => {
	cleanup();
});

it("counts unique run ids and shows running or latest terminal status first", () => {
	const runs = mergeSubagentRunsByRunId([
		{ key: "run-old", runId: "run-old", agent: "review", to: "review", status: "error", startedAt: 100 },
		{ key: "run-new", runId: "run-new", agent: "review", to: "review", status: "done", startedAt: 200 },
		{ key: "run-new", runId: "run-new", agent: "review", to: "review", status: "running", startedAt: 200 },
	]);
	const groups = groupChainNodesByBot(extractChainNodesFromRuns(runs));
	expect(runs).toHaveLength(2);
	expect(groups[0]?.count).toBe(2);
	expect(groups[0]?.latest.status).toBe("running");
	expect(extractChainNodesFromRuns([{ key: "legacy", agent: "analysis", status: "done" }])).toHaveLength(1);

	const terminal = groupChainNodesByBot(
		extractChainNodesFromRuns(
			mergeSubagentRunsByRunId([
				{ key: "run-old", runId: "run-old", agent: "review", to: "review", status: "error" },
				{ key: "run-new", runId: "run-new", agent: "review", to: "review", status: "done" },
			]),
		),
	);
	expect(terminal[0]?.latest.status).toBe("done");
});

it("shows a concise folded summary and expands the brief, visible activity, and result", () => {
	const output =
		"# Review report\n\n- Checked three figures against the statistics table.\n- No data leakage or formula mismatch.";
	expect(summarizeSubagentOutput(output)).toBe("Review report");
	render(
		<SubagentRunsStrip
			runs={[
				{
					key: "run-1",
					runId: "run-1",
					agent: "review",
					from: "main",
					to: "review",
					task: "Review the main figures and statistics table.",
					brief: { goal: "Check the reported results", scope: "Figures and statistics" },
					reviewFiles: ["results/report.md"],
					status: "done",
					verdict: "pass",
					recentActivities: [
						{
							seq: 1,
							kind: "tool",
							toolCallId: "read-1",
							toolName: "read",
							argsSummary: "report.md",
							status: "done",
							occurredAt: "2026-12-10T00:00:00.000Z",
						},
						{
							seq: 2,
							kind: "tool",
							toolCallId: "think-1",
							toolName: "thinking",
							argsSummary: "private reasoning",
							status: "done",
							occurredAt: "2026-12-10T00:00:01.000Z",
						},
					],
				},
			]}
			outputs={{ "run-1": output }}
		/>,
	);
	const row = screen.getByTestId("subagent-run-row");
	expect(row.textContent).toContain("main → review");
	expect(row.textContent).toContain("Review report");
	expect(row.getAttribute("aria-label")).not.toContain("Connecting");
	expect(row.getAttribute("aria-label")).not.toContain('{"');
	expect(screen.getAllByTestId("subagent-dispatch-card")).toHaveLength(1);
	fireEvent.click(row);
	const expanded = screen.getByTestId("subagent-expanded-report");
	expect(expanded.textContent).toContain("Check the reported results");
	expect(expanded.textContent).toContain("Checked three figures against the statistics table");
	expect(expanded.textContent).not.toContain("private reasoning");
	fireEvent.click(screen.getByRole("button", { name: "Expand brief" }));
	expect(expanded.textContent).toContain("Review the main figures and statistics table.");
	expect(expanded.textContent).toContain("results/report.md");
});

it("only renders the active pill for running runs and opens its anchored list", () => {
	const scrollIntoView = vi.fn();
	Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
		configurable: true,
		value: scrollIntoView,
	});
	const run = {
		key: "run-live",
		runId: "run-live",
		agent: "analysis",
		from: "main",
		to: "analysis",
		task: "Compare the result tables.",
		status: "running" as const,
		stepCount: 3,
		currentAction: "Read results.csv",
		startedAt: Date.now() - 90_000,
		lastActivityAt: new Date().toISOString(),
	};
	render(
		<>
			<ActiveSubagentsPill runs={[run]} />
			<SubagentRunsStrip runs={[run]} />
		</>,
	);
	fireEvent.click(screen.getByTestId("active-subagents-trigger"));
	expect(screen.getByTestId("active-subagents-popover").textContent).toContain("main → analysis");
	expect(screen.getByTestId("active-subagents-popover").textContent).toContain("Read results.csv");
	fireEvent.click(
		within(screen.getByTestId("active-subagents-popover")).getByRole("button", { name: /main → analysis/ }),
	);
	expect(scrollIntoView).toHaveBeenCalledOnce();
	expect(screen.getByTestId("subagent-dispatch-card").className).toContain("is-targeted");
});

it("omits an inactive pill and renders duplicate run ids as one card", () => {
	const run = { key: "same", runId: "same", agent: "review", status: "done" as const };
	const { rerender } = render(<ActiveSubagentsPill runs={[run]} />);
	expect(screen.queryByTestId("active-subagents-trigger")).toBeNull();
	rerender(<SubagentRunsStrip runs={[run, { ...run, key: "duplicate" }]} />);
	expect(screen.getAllByTestId("subagent-dispatch-card")).toHaveLength(1);
});

it("keeps run details out of unbounded accessible names", () => {
	const run = {
		key: "long-action",
		runId: "long-action",
		agent: "analysis",
		to: "analysis",
		status: "running" as const,
		currentAction: `token=private ${"x".repeat(4000)}`,
	};
	render(<SubagentRunsStrip runs={[run]} />);
	expect(screen.getByTestId("subagent-run-row").getAttribute("aria-label")?.length).toBeLessThanOrEqual(240);
});

it("lets the four default activity rows render fully and scrolls only after expanding all", () => {
	const recentActivities = Array.from({ length: 6 }, (_, index) => ({
		seq: index + 1,
		kind: "tool" as const,
		toolCallId: `call-${index + 1}`,
		toolName: "read",
		argsSummary: `file-${index + 1}.md`,
		status: "done" as const,
		occurredAt: new Date(Date.now() + index).toISOString(),
	}));
	render(
		<SubagentRunsStrip
			runs={[
				{ key: "activity-run", runId: "activity-run", agent: "analysis", status: "done", recentActivities },
			]}
		/>,
	);
	fireEvent.click(screen.getByTestId("subagent-run-row"));
	const list = screen.getByRole("list", { name: "Live activity" });
	expect(within(list).getAllByRole("listitem")).toHaveLength(4);
	expect(list.className).not.toContain("is-scrollable");
	fireEvent.click(screen.getByRole("button", { name: "Show all 6 updates" }));
	expect(within(list).getAllByRole("listitem")).toHaveLength(6);
	expect(list.className).toContain("is-scrollable");
});

it("keeps long stalled status text shrinkable within the dispatch row", () => {
	render(
		<SubagentRunsStrip
			runs={[
				{
					key: "stalled-review",
					runId: "stalled-review",
					agent: "review",
					status: "running",
					startedAt: Date.now() - 8 * 60_000,
					lastActivityAt: new Date(Date.now() - 8 * 60_000).toISOString(),
				},
			]}
		/>,
	);
	const status = screen.getByTestId("subagent-run-status");
	expect(status.textContent).toContain("Possibly stalled");
	expect(status.className).toContain("v2-subrun-status-label");
	expect(status.closest(".v2-subrun-row")?.getAttribute("aria-label")).toContain(status.textContent);
});
