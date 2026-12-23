import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent, SessionMessage } from "@drone/shared";
import type { DroneEvent, SubBotReceipt } from "@gyoungwe/drone-contracts/nsh-protocol";
import { makeDeliverFilesTool } from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendServices } from "../src/create-backend";
import { mapSessionMessages } from "../src/nsh-host/conversation-trace";
import { bridgeBackendEvents } from "../src/nsh-host/events-bridge";
import { receiptSnapshot } from "../src/nsh-host/receipt-projection";
import { formatToolArgsSummary } from "../src/nsh-host/trace-detail";
import { receiptEntries } from "../src/session/custom-entries";

const tempDirs: string[] = [];

async function makeTempWorkspace(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function createBridgeHarness() {
	let listener: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const messageIds = new Map<string, string>();
	const detach = bridgeBackendEvents(
		{
			sessions: {
				onEvent: (fn: (sessionId: string, event: SessionEvent) => void) => {
					listener = fn;
					return () => {
						listener = undefined;
					};
				},
			},
		} as unknown as Partial<BackendServices>,
		(ev) => emitted.push(ev),
		messageIds,
	);
	return {
		send: (sessionId: string, event: unknown) => listener?.(sessionId, event as SessionEvent),
		emitted,
		messageIds,
		detach,
	};
}

describe("deliver_files tool metadata & trace summary", () => {
	it("infers ext/kind/relativePath/exists and preserves explicit kind & primary", async () => {
		const cwd = await makeTempWorkspace("i576-deliver-tool-");
		await mkdir(join(cwd, "outputs"), { recursive: true });
		await writeFile(join(cwd, "outputs", "report.md"), "# Final Report\n");
		await writeFile(join(cwd, "outputs", "plot.png"), "png-bytes");
		await writeFile(join(cwd, "outputs", "summary.csv"), "a,b\n1,2\n");
		await writeFile(join(cwd, "outputs", "run.py"), "print(1)\n");
		await writeFile(join(cwd, "outputs", "explore.ipynb"), "{}");

		const tool = makeDeliverFilesTool();
		const res = await tool.execute(
			"call-1",
			{
				files: [
					{ path: "outputs/report.md", title: "主报告", kind: "report", primary: true },
					{ path: "outputs/plot.png" },
					{ path: "outputs/summary.csv", title: "汇总表" },
					{ path: "outputs/run.py" },
					{ path: "outputs/explore.ipynb" },
				],
			},
			undefined,
			undefined,
			{ cwd } as never,
		);
		const files = res.details.files;
		expect(files).toHaveLength(5);
		expect(files[0]).toMatchObject({
			path: join(cwd, "outputs", "report.md"),
			relativePath: "outputs/report.md",
			title: "主报告",
			ext: "MD",
			kind: "report",
			primary: true,
			exists: true,
		});
		expect(files[1]).toMatchObject({
			ext: "PNG",
			kind: "figure",
			exists: true,
			relativePath: "outputs/plot.png",
		});
		expect(files[2]).toMatchObject({ ext: "CSV", kind: "table", exists: true });
		expect(files[3]).toMatchObject({ ext: "PY", kind: "script", exists: true });
		expect(files[4]).toMatchObject({ ext: "IPYNB", kind: "notebook", exists: true });
	});

	it("formats deliver_files tool args summary in concise Chinese", () => {
		expect(
			formatToolArgsSummary("deliver_files", {
				files: [
					{ path: "outputs/inventory.md", title: "项目清单" },
					{ path: "outputs/summary.csv", title: "结果汇总" },
				],
			}),
		).toBe("交付 2 个产物：项目清单、结果汇总");
		expect(
			formatToolArgsSummary("deliver_files", {
				files: [{ path: "a.md" }, { path: "b.png" }, { path: "c.csv" }, { path: "d.pdf" }],
			}),
		).toBe("交付 4 个产物：a.md、b.png、c.csv等");
	});
});

async function createReplayFixture() {
	const root = await makeTempWorkspace("i576-replay-");
	const cwd = join(root, "workspace");
	const aliasCwd = join(root, "workspace-link");
	await mkdir(join(cwd, "reports"), { recursive: true });
	await mkdir(join(cwd, "tmp"), { recursive: true });
	await symlink(cwd, aliasCwd, process.platform === "win32" ? "junction" : "dir");

	const reportPath = join(cwd, "reports", "final-report.md");
	const figPath = join(cwd, "reports", "fig1.png");
	const scriptPath = join(cwd, "reports", "helper.py");
	await writeFile(reportPath, "# Report\n");
	await writeFile(figPath, "png");
	await writeFile(scriptPath, "print(1)\n");
	await writeFile(join(cwd, "reports", "metrics.csv"), "x,y\n1,2\n");
	await writeFile(join(cwd, "tmp", "scratch.txt"), "temp");

	const receiptMarker: SessionMessage = {
		role: "user",
		text: "",
		thinking: "",
		tools: [],
		images: [],
		timestamp: 15,
	};
	receiptEntries.set(receiptMarker, {
		v: 1,
		parentSessionId: "s-main",
		cwd,
		runId: "run-sub-1",
		handoffId: "ho-1",
		childSessionId: "s-child-1",
		botId: "analysis",
		botDisplayName: "分析助手",
		revision: 1,
		createdAt: 15,
		outcome: "succeeded",
		summary: "分析完成",
		artifacts: [
			{ path: "reports/final-report.md", kind: "document", summary: "子助手初稿" },
			{ path: "reports/metrics.csv", kind: "table", summary: "指标汇总表" },
			{ path: "tmp/scratch.txt", kind: "other", summary: "临时文件" },
		],
		isUnreported: false,
		verification: "signed",
	});
	return { cwd, aliasCwd, reportPath, figPath, scriptPath, receiptMarker };
}

function makeDeliverTool(id: string, files: Record<string, unknown>[]) {
	return { id, name: "deliver_files", args: "{}", output: "Delivered", isError: false, details: { files } };
}

describe("historical replay turn-tail deliverables projection", () => {
	it("projects deliverables onto turn-tail assistant message only, dedupes symlink/receipt, sorts, and isolates turns", async () => {
		const { cwd, aliasCwd, reportPath, figPath, scriptPath, receiptMarker } = await createReplayFixture();
		const raw: SessionMessage[] = [
			{ role: "user", text: "请分析并交付报告", thinking: "", tools: [], images: [], timestamp: 10 },
			receiptMarker,
			{
				role: "assistant",
				text: "中间进展说明",
				thinking: "",
				tools: [
					makeDeliverTool("call-d1", [
						{
							path: join(aliasCwd, "reports", "final-report.md"),
							title: "旧标题",
							bytes: 9,
							kind: "document",
							exists: true,
						},
						{ path: scriptPath, title: "辅助脚本", bytes: 9, kind: "script", exists: true },
					]),
				],
				images: [],
				timestamp: 20,
			},
			{
				role: "assistant",
				text: "全部完成，以下是最终结论。",
				thinking: "",
				tools: [
					makeDeliverTool("call-d2", [
						{
							path: reportPath,
							title: "最终分析报告",
							bytes: 9,
							kind: "report",
							primary: true,
							exists: true,
							review: { independent: true },
						},
						{ path: figPath, title: "主图 1", bytes: 3, kind: "figure", exists: true },
					]),
				],
				images: [],
				timestamp: 30,
			},
			{ role: "user", text: "下一轮纯问答", thinking: "", tools: [], images: [], timestamp: 40 },
			{ role: "assistant", text: "好的，没有新文件。", thinking: "", tools: [], images: [], timestamp: 50 },
		];

		const rows = mapSessionMessages(raw, undefined, { sessionId: "s-main", cwd });
		const turn1 = rows.filter((r) => r.role === "assistant" && !r.subagentHandoff && r.createdAt <= 30);
		expect(turn1).toHaveLength(2);
		expect(turn1[0]?.deliverables).toBeUndefined();
		const tail = turn1[1]?.deliverables ?? [];
		expect(tail.map((d) => ({ title: d.title, source: d.source, kind: d.kind, primary: d.primary }))).toEqual(
			[
				{ title: "最终分析报告", source: "deliver_files", kind: "report", primary: true },
				{ title: "主图 1", source: "deliver_files", kind: "figure", primary: undefined },
				{ title: "辅助脚本", source: "deliver_files", kind: "script", primary: undefined },
				{ title: "metrics.csv", source: "subbot_receipt", kind: "table", primary: undefined },
			],
		);
		expect(tail[0]?.review).toEqual({ independent: true });
		expect(tail.some((d) => d.path.includes("scratch.txt"))).toBe(false);
		expect(rows.at(-1)?.deliverables).toBeUndefined();
	});
});

async function createBlindIsolationFixture() {
	const root = await makeTempWorkspace("i576-blind-iso-");
	const cwd = join(root, "proj");
	const agentDir = join(root, "agent");
	await mkdir(join(cwd, "review"), { recursive: true });
	await mkdir(join(agentDir, "pi-bots"), { recursive: true });
	await writeFile(join(cwd, "review", "blind-secret.md"), "# Blind Review Secret\n");
	await writeFile(
		join(agentDir, "pi-bots", "plans-ledger.json"),
		JSON.stringify({
			plans: { "plan-1": { planId: "plan-1", projectDir: cwd } },
			tickets: [
				{
					planId: "plan-1",
					ticketId: "t-blind",
					status: "in_progress",
					assigneeBotId: "review",
					blindVisibility: "isolated",
					childSessionId: "s-blind-child",
				},
			],
			members: [],
		}),
	);
	const isolatedMarker: SessionMessage = {
		role: "user",
		text: "",
		thinking: "",
		tools: [],
		images: [],
		timestamp: 15,
	};
	receiptEntries.set(isolatedMarker, {
		v: 1,
		parentSessionId: "s-main",
		cwd,
		runId: "run-blind-1",
		handoffId: "ho-blind",
		childSessionId: "s-blind-child",
		botId: "review",
		botDisplayName: "审稿助手",
		revision: 1,
		createdAt: 15,
		outcome: "succeeded",
		summary: "盲审结论",
		artifacts: [{ path: "review/blind-secret.md", kind: "report" }],
		isUnreported: false,
		verification: "signed",
	});
	return { cwd, agentDir, isolatedMarker };
}

describe("blind-review isolation for deliverables", () => {
	it("never leaks blind-review isolated subbot receipt artifacts into main deliverables", async () => {
		const { cwd, agentDir, isolatedMarker } = await createBlindIsolationFixture();
		const raw: SessionMessage[] = [
			{ role: "user", text: "启动盲审", thinking: "", tools: [], images: [], timestamp: 10 },
			isolatedMarker,
			{ role: "assistant", text: "已安排盲审。", thinking: "", tools: [], images: [], timestamp: 20 },
		];
		const rows = mapSessionMessages(raw, agentDir, { sessionId: "s-main", cwd });
		expect(rows.every((r) => !r.deliverables || r.deliverables.length === 0)).toBe(true);
		expect(JSON.stringify(rows)).not.toContain("blind-secret.md");
	});
});

function makeLiveReceipt(cwd: string, tablePath: string): SubBotReceipt {
	return {
		receiptKey: "s1:run-1:ho-1",
		parentSessionId: "s1",
		runId: "run-1",
		handoffId: "ho-1",
		childSessionId: "c1",
		botId: "analysis",
		botDisplayName: "分析助手",
		revision: 1,
		createdAt: 100,
		outcome: "succeeded",
		summary: "done",
		artifacts: [
			{ path: tablePath, kind: "table", summary: "数据表" },
			{ path: join(cwd, "tmp", "debug.log"), kind: "other" },
		],
		isUnreported: false,
		verification: "signed",
	};
}

describe("live streaming turn deliverables via events-bridge", () => {
	it("streams deliverables on tool_execution_end and agent_end, merges subbot receipt, and clears on next turn", async () => {
		const cwd = await makeTempWorkspace("i576-live-");
		const reportPath = join(cwd, "report.md");
		const tablePath = join(cwd, "table.csv");
		await writeFile(reportPath, "# Live Report\n");
		await writeFile(tablePath, "k,v\n1,2\n");

		const { send, emitted, messageIds, detach } = createBridgeHarness();
		send("s1", { type: "agent_start" });
		const msg1 = messageIds.get("s1");
		send("s1", {
			type: "subagent_lifecycle",
			runId: "run-1",
			childSessionId: "c1",
			botName: "analysis",
			lifecycleState: "completed",
			receiptSnapshot: receiptSnapshot(makeLiveReceipt(cwd, tablePath)),
		});
		send("s1", {
			type: "tool_execution_end",
			toolCallId: "tc-deliver",
			toolName: "deliver_files",
			isError: false,
			result: {
				details: {
					files: [{ path: reportPath, title: "核心报告", kind: "report", primary: true, exists: true }],
				},
			},
		});
		send("s1", { type: "agent_end", messages: [] });

		const deltas = emitted.filter(
			(e): e is Extract<DroneEvent, { type: "stream_delta" }> =>
				e.type === "stream_delta" && Array.isArray(e.deliverables) && e.deliverables.length > 0,
		);
		expect(deltas.length).toBeGreaterThanOrEqual(3);
		expect(deltas.at(-1)?.done).toBe(true);
		expect(deltas.at(-1)?.messageId).toBe(msg1);
		expect(deltas.at(-1)?.deliverables?.map((d) => ({ title: d.title, source: d.source }))).toEqual([
			{ title: "核心报告", source: "deliver_files" },
			{ title: "table.csv", source: "subbot_receipt" },
		]);

		emitted.length = 0;
		send("s1", { type: "message_start", message: { role: "user", content: "第二轮问题" } });
		send("s1", { type: "agent_start" });
		send("s1", { type: "agent_end", messages: [] });
		const nextTerminal = emitted.find(
			(e): e is Extract<DroneEvent, { type: "stream_delta" }> => e.type === "stream_delta" && e.done === true,
		);
		expect(nextTerminal?.deliverables).toBeUndefined();
		detach();
	});
});
