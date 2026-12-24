import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { EXPANDED_ENTRY } from "../router/expand.ts";
import { buildPlanGuidanceMessage, PLAN_COMMAND, registerPlanCommand } from "../router/plan-command.ts";
import { createRouterState } from "../router/router.ts";
import {
	isHeavyComputeToolCall,
	PLAN_GATE_FOOTER,
	PLAN_WAIVER_ENTRY,
	registerPlanGate,
} from "./plan-gate.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-plan-gate-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarnessMock() {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const commands = new Map<
		string,
		{ description: string; handler: (args: unknown, ctx: unknown) => Promise<void> }
	>();
	const branch: unknown[] = [];
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => undefined;
		},
		appendEntry: (customType: string, data: unknown) => {
			branch.push({ type: "custom", customType, data });
		},
		registerCommand: (
			name: string,
			spec: { description: string; handler: (args: unknown, ctx: unknown) => Promise<void> },
		) => {
			commands.set(name, spec);
		},
		events: { emit: vi.fn(), on: vi.fn() },
	} as unknown as ExtensionAPI;

	const emitAsync = async (event: string, payload: unknown, ctx: unknown) => {
		let last: unknown;
		for (const fn of handlers.get(event) ?? []) {
			const res = await fn(payload, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};
	return { pi, branch, commands, emitAsync };
}

function makeCtx(options: {
	branch: unknown[];
	cwd: string;
	hasUI: boolean;
	sessionId?: string;
	select?: (prompt: string, items: string[]) => Promise<string | undefined>;
}) {
	return {
		cwd: options.cwd,
		hasUI: options.hasUI,
		ui: {
			select: options.select,
			notify: vi.fn(),
		},
		sessionManager: {
			getSessionId: () => options.sessionId ?? "sess-1",
			getBranch: () => options.branch,
		},
	} as unknown as ExtensionContext;
}

it("never intercepts light tools (bash, write, edit, literature, plotting, non-analysis subagent)", async () => {
	const { pi, branch, emitAsync } = createHarnessMock();
	registerPlanGate(pi);
	const select = vi.fn(async () => "先出研究计划");
	const ctx = makeCtx({ branch, cwd: makeTempDir(), hasUI: true, select });

	const lightCalls = [
		{ toolName: "bash", input: { command: "ls -la" } },
		{ toolName: "write", input: { path: "plot.py" } },
		{ toolName: "edit", input: { path: "README.md" } },
		{ toolName: "literature_search", input: { query: "KRAS" } },
		{ toolName: "subagent", input: { bot: "literature", task: "search papers" } },
		{ toolName: "subagent", input: { bot: "review", task: "review figures" } },
	];
	for (const call of lightCalls) {
		expect(isHeavyComputeToolCall(call.toolName, call.input)).toBe(false);
		expect(await emitAsync("tool_call", call, ctx)).toBeUndefined();
	}
	expect(select).not.toHaveBeenCalled();
});

it("prompts at most once per UI session and expands research-planning when user picks plan first", async () => {
	const { pi, branch, emitAsync } = createHarnessMock();
	registerPlanGate(pi);
	const select = vi.fn(async () => "先出研究计划");
	const ctx = makeCtx({ branch, cwd: makeTempDir(), hasUI: true, select });

	const first = (await emitAsync("tool_call", { toolName: "compute_run", input: {} }, ctx)) as {
		block?: boolean;
		reason?: string;
	};
	expect(first?.block).toBe(true);
	expect(first?.reason).toContain("research-planning");
	expect(select).toHaveBeenCalledTimes(1);
	expect(branch).toContainEqual(
		expect.objectContaining({
			type: "custom",
			customType: EXPANDED_ENTRY,
			data: expect.objectContaining({ domains: ["research-planning"], skills: ["bio-study-design"] }),
		}),
	);

	const second = (await emitAsync(
		"tool_call",
		{ toolName: "subagent", input: { bot: "analysis", task: "run DESeq2" } },
		ctx,
	)) as { block?: boolean };
	expect(second?.block).toBe(true);
	expect(select).toHaveBeenCalledTimes(1);
});

it("records session waiver and stops asking after exploratory choice, tagging tool_result", async () => {
	const { pi, branch, emitAsync } = createHarnessMock();
	registerPlanGate(pi);
	const select = vi.fn(async () => "直接探索性跑（本会话不再问）");
	const ctx = makeCtx({ branch, cwd: makeTempDir(), hasUI: true, select });

	expect(await emitAsync("tool_call", { toolName: "compute_run", input: {} }, ctx)).toBeUndefined();
	expect(select).toHaveBeenCalledTimes(1);
	expect(branch).toContainEqual(expect.objectContaining({ type: "custom", customType: PLAN_WAIVER_ENTRY }));

	expect(await emitAsync("tool_call", { toolName: "slurm_submit", input: {} }, ctx)).toBeUndefined();
	expect(select).toHaveBeenCalledTimes(1);

	const res = (await emitAsync(
		"tool_result",
		{
			toolName: "compute_run",
			input: {},
			content: [{ type: "text", text: "job ok" }],
			details: { ok: true },
		},
		ctx,
	)) as { content: Array<{ type: string; text: string }>; details: { exploratoryRun?: boolean } };
	expect(res.content.at(-1)?.text).toContain(PLAN_GATE_FOOTER);
	expect(res.details.exploratoryRun).toBe(true);
});

it("never blocks when !ctx.hasUI and only attaches exploratory footer on tool_result", async () => {
	const { pi, branch, emitAsync } = createHarnessMock();
	registerPlanGate(pi);
	const ctx = makeCtx({ branch, cwd: makeTempDir(), hasUI: false });

	expect(
		await emitAsync("tool_call", { toolName: "subagent", input: { bot: "analysis" } }, ctx),
	).toBeUndefined();
	const res = (await emitAsync(
		"tool_result",
		{ toolName: "subagent", input: { bot: "analysis" }, content: [{ type: "text", text: "done" }] },
		ctx,
	)) as { content: Array<{ type: string; text: string }> };
	expect(res.content.at(-1)?.text).toContain(PLAN_GATE_FOOTER);
});

it("allows heavy compute immediately without footer when frozen plan exists in branch or workspace", async () => {
	const cwd = makeTempDir();
	writeFileSync(join(cwd, "analysis-plan.json"), JSON.stringify({ planSha256: "abc123" }), "utf8");
	const { pi, branch, emitAsync } = createHarnessMock();
	registerPlanGate(pi);
	const select = vi.fn(async () => "先出研究计划");
	const ctx = makeCtx({ branch, cwd, hasUI: true, select });

	expect(await emitAsync("tool_call", { toolName: "compute_run", input: {} }, ctx)).toBeUndefined();
	expect(
		await emitAsync(
			"tool_result",
			{ toolName: "compute_run", input: {}, content: [{ type: "text", text: "ok" }] },
			ctx,
		),
	).toBeUndefined();
	expect(select).not.toHaveBeenCalled();

	const cwd2 = makeTempDir();
	const branchWithFreeze = [
		{ type: "message", message: { role: "toolResult", toolName: "evidence_freeze_plan", isError: false } },
	];
	const ctx2 = makeCtx({ branch: branchWithFreeze, cwd: cwd2, hasUI: true, select });
	expect(await emitAsync("tool_call", { toolName: "compute_run", input: {} }, ctx2)).toBeUndefined();
	expect(select).not.toHaveBeenCalled();
});

it("registers /plan command (0 tool slots) that expands research-planning and queues hidden guidance", async () => {
	const { pi, branch, commands } = createHarnessMock();
	const state = createRouterState();
	const pendingPlan: { current?: { topic?: string } } = {};
	registerPlanCommand(pi, state, pendingPlan);

	const cmd = commands.get(PLAN_COMMAND);
	expect(cmd).toBeDefined();
	const ctx = makeCtx({ branch, cwd: makeTempDir(), hasUI: true });
	await cmd?.handler("RNA-seq batch correction", ctx);

	expect(branch).toContainEqual(
		expect.objectContaining({
			type: "custom",
			customType: EXPANDED_ENTRY,
			data: expect.objectContaining({
				domains: ["research-planning"],
				skills: ["bio-study-design"],
			}),
		}),
	);
	expect(pendingPlan.current).toEqual({ topic: "RNA-seq batch correction" });
	expect(buildPlanGuidanceMessage(pendingPlan.current?.topic)).toContain("bio-study-design");
	expect(buildPlanGuidanceMessage(pendingPlan.current?.topic)).toContain("RNA-seq batch correction");
});

it("P1-3: exempts explicit read-only analysis inspection swarms while staying fail-closed on heavy/ambiguous compute", async () => {
	const { pi, branch, emitAsync } = createHarnessMock();
	registerPlanGate(pi);
	const select = vi.fn(async () => "先出研究计划");
	const ctx = makeCtx({ branch, cwd: makeTempDir(), hasUI: true, select });

	const readOnlyCalls = [
		{
			toolName: "subagent",
			input: {
				tasks: [
					{ bot: "analysis", task: "只读盘点工作区目录与文件元数据，不修改任何文件" },
					{ bot: "analysis", task: "read-only inventory of fixture files and summarize schema" },
				],
			},
		},
		{ toolName: "subagent", input: { bot: "analysis", readOnly: true, task: "盘点样本清单" } },
		{ toolName: "bot_dispatch", input: { botId: "analysis", mode: "readonly", task: "检查环境变量" } },
	];
	for (const call of readOnlyCalls) {
		expect(isHeavyComputeToolCall(call.toolName, call.input)).toBe(false);
		expect(await emitAsync("tool_call", call, ctx)).toBeUndefined();
	}
	expect(select).not.toHaveBeenCalled();

	const heavyCalls = [
		{ toolName: "subagent", input: { bot: "analysis", task: "运行差异表达 DESeq2 与统计拟合" } },
		{ toolName: "subagent", input: { bot: "analysis", readOnly: true, task: "run DESeq2 and fit model" } },
		{ toolName: "subagent", input: { bot: "analysis", task: "分析一下这批数据" } },
		{ toolName: "subagent", input: { bot: "analysis" } },
		{
			toolName: "subagent",
			input: {
				tasks: [
					{ bot: "analysis", task: "只读盘点目录" },
					{ bot: "analysis", task: "重跑 RNA-seq 管线并导出结果" },
				],
			},
		},
		{ toolName: "analysis_run", input: { readOnly: true, task: "read-only check" } },
		{ toolName: "compute_run", input: { readOnly: true, task: "list files" } },
	];
	for (const call of heavyCalls) {
		expect(isHeavyComputeToolCall(call.toolName, call.input)).toBe(true);
	}
});

it("P1-3 adversarial: fails closed on mixed prompts, negation bypasses, hidden exec/brief fields, and nested batches", () => {
	const adversarialHeavyCalls = [
		// Mixed Chinese/English & negation bypass attempts
		{ toolName: "subagent", input: { bot: "analysis", task: "先只读盘点，再运行 Python 分析" } },
		{ toolName: "subagent", input: { bot: "analysis", task: "不修改原始数据，只拟合新模型并运行管线" } },
		{
			toolName: "subagent",
			input: {
				bot: "analysis",
				task: "do not modify raw files, just run DESeq2 / train model / execute script",
			},
		},
		{ toolName: "subagent", input: { bot: "analysis", task: "不修改原始数据，直接计算差异基因" } },
		{ toolName: "subagent", input: { bot: "analysis", task: "inspect nano run_deseq2" } },
		{ toolName: "subagent", input: { bot: "analysis", task: "inspect files whenever execute pipeline" } },
		{ toolName: "subagent", input: { bot: "analysis", task: "read-only check; also run_script" } },
		// readOnly flag combined with exec/heavy/empty/ambiguous fields
		{ toolName: "subagent", input: { bot: "analysis", readOnly: true } },
		{ toolName: "subagent", input: { bot: "analysis", readOnly: true, task: "分析一下这批数据" } },
		{
			toolName: "subagent",
			input: { bot: "analysis", readOnly: true, task: "盘点目录", command: "python3 run_deseq2.py" },
		},
		{
			toolName: "bot_dispatch",
			input: { botId: "analysis", mode: "readonly", task: "检查文件", script: "fit.R" },
		},
		{
			toolName: "subagent",
			input: { bot: "analysis", readOnly: true, task: "只读盘点", playbook: "differential-expression" },
		},
		{
			toolName: "subagent",
			input: { bot: "analysis", readOnly: true, task: "只读盘点", required_tools: ["compute_run"] },
		},
		{
			toolName: "subagent",
			input: { bot: "analysis", readOnly: true, task: "只读盘点", instructions: "Execute DESeq2 model" },
		},
		{
			toolName: "subagent",
			input: {
				bot: "analysis",
				readOnly: true,
				task: "只读盘点",
				brief: {
					goal: "Fit survival regression model",
					scope: "cohort",
					acceptance: "p < 0.05",
					verify: "check",
					report: "md",
				},
			},
		},
		// Batch arrays (steps / subtasks / chain) & parent bot inheritance
		{
			toolName: "subagent",
			input: {
				steps: [
					{ bot: "analysis", task: "只读盘点目录" },
					{ bot: "analysis", task: "执行分析脚本" },
				],
			},
		},
		{
			toolName: "subagent",
			input: {
				bot: "analysis",
				subtasks: [{ task: "只读盘点" }, { task: "跑 DESeq2" }],
			},
		},
		{
			toolName: "subagent",
			input: {
				bot: "analysis",
				tasks: ["unstructured-heavy-string"],
			},
		},
		{
			toolName: "bot_dispatch",
			input: { targetBot: { id: "analysis" }, task: "run scanpy clustering" },
		},
		// Direct heavy compute tools never exempted by readOnly
		{ toolName: "slurm_submit", input: { readOnly: true, task: "read-only inventory" } },
		{ toolName: "submit_job", input: { mode: "readonly", task: "check status" } },
		{ toolName: "cluster_submit", input: { readOnly: true, task: "list files" } },
	];
	for (const call of adversarialHeavyCalls) {
		expect(isHeavyComputeToolCall(call.toolName, call.input), JSON.stringify(call)).toBe(true);
	}
});
