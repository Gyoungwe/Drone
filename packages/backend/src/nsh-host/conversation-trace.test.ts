import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	capabilityStep,
	mapSessionMessages,
	modelError,
	modelErrorStep,
	recallSteps,
	routing,
	toolStep,
} from "./conversation-trace";
import { conversationFiles, requireDirectory } from "./handlers/conversation-files";
import { formatRouteDetail } from "./trace-detail";

it("accepts only bounded capability metadata from custom entries", () => {
	const customType = "drone:capability/loaded/v1";
	const data = {
		v: 1,
		turnId: "example",
		kind: "skill",
		name: "review",
		source: "research",
		status: "done",
		count: 2,
		args: "private",
	};
	const step = capabilityStep({ customType, data });
	expect(step?.capability).toEqual({ kind: "skill", name: "review", source: "research", count: 2 });
	expect(capabilityStep({ customType, data: { ...data, name: "/private/data" } })).toBeUndefined();
	expect(capabilityStep({ customType, data: { ...data, v: 2 } })).toBeUndefined();
});

it("exposes route domains separately from capability calls without forwarding prompt text", () => {
	const step = routing({
		domains: ["literature-web"],
		source: "rule",
		named: [],
		confidence: 1,
		text: "private",
	});
	expect(step.label).toBe("任务分配");
	expect(step.domains).toEqual(["literature-web"]);
	expect(step.detail).toBe("规则快速路由 · 命中：文献检索（置信度 100%）");
	expect(JSON.stringify(step)).not.toContain("private");
	expect(toolStep("load", "capability_load", "running").label).toBe("展开能力");
	expect(toolStep("sub", "subagent", "running")).toMatchObject({ kind: "jev", label: "委派子助手" });
	expect(toolStep("del", "delegate_task", "error")).toMatchObject({
		kind: "jev",
		label: "委派子助手",
		detail: "委派子助手失败，请检查输入和访问权限。",
	});
	expect(toolStep("sub-st", "subagent_status", "done")).toMatchObject({ kind: "jev", label: "查看子任务" });
});

it("maps tool receipts to bounded references without bodies or unsafe paths", () => {
	const memory = { action: "read", layer: "project", entry: { name: "约定", body: "private" } };
	const step = toolStep("m", "memory_save", "done", memory);
	expect(step.sources).toEqual([{ title: "约定", scope: "project" }]);
	expect(JSON.stringify(step)).not.toContain("private");
	expect(toolStep("m", "memory_save", "error", memory).sources).toBeUndefined();
	const replay = mapSessionMessages([
		{
			role: "assistant",
			text: "完成",
			thinking: "",
			images: [],
			timestamp: 1,
			tools: [{ id: "m", name: "memory_save", args: "", output: JSON.stringify(memory), isError: false }],
		},
	]);
	expect(replay[0]?.processSteps?.[0]?.sources).toEqual(step.sources);
	expect(JSON.stringify(replay)).not.toContain("private");
	const note = (path: string) => toolStep("k", "research_read_knowledge", "done", { path, hash: "v1" });
	expect(note("notes/example.md").sources).toEqual([{ title: "example", path: "notes/example.md" }]);
	expect(note("../example.md").sources).toBeUndefined();
});

it("rechecks a selected file when dispatching and accepts only the original folder", async () => {
	const dir = await mkdtemp(join(tmpdir(), "s34-"));
	const path = join(dir, "agenda.txt");
	try {
		await writeFile(path, "周会议程");
		const files = conversationFiles({ ...ctx, workspaceRoots: new Set<string>() }, async (folder) =>
			folder ? dir : path,
		);
		const file = await files.pick();
		expect(file?.name).toBe("agenda.txt");
		await files.validate([file?.path]);
		await rename(path, join(dir, "moved.txt"));
		await expect(files.validate([file?.path])).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
		await expect(files.authorize(tmpdir())).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH" });
		expect(await files.authorize(dir)).toBe(true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
const ctx = {
	agentDir: join(tmpdir(), "test-agent"),
	backend: {},
	workspaceRoots: new Set([tmpdir()]),
	defaultCwd: tmpdir(),
	emitEvent: () => undefined,
};
it("retains citations, sanitized thinking/tool args and handoffs without raw output or secrets", () => {
	const blank = { role: "assistant" as const, thinking: "", tools: [], text: "", timestamp: 1, images: [] };
	const recall = {
		memoryTitles: ["实验记录"],
		knowledgeItems: [{ title: "资料", path: "ref.md" }],
		knowledgeCount: 1,
		durableCount: 1,
		observationCount: 0,
	};
	const rows = mapSessionMessages([
		blank,
		{ ...blank, contextRecall: recall },
		{
			...blank,
			text: "完成",
			thinking: "核对配置 Bearer secret_token_123",
			tools: [
				{
					id: "t",
					name: "read",
					args: JSON.stringify({ path: "notes/agenda.md" }),
					output: "private-raw-output",
					isError: true,
				},
			],
		},
		{
			role: "subagent",
			timestamp: 5,
			runs: [
				{
					agent: "analysis",
					childSessionId: "child",
					status: "done",
					task: "核对资料",
					verdict: "pass",
					checksRun: [{ name: "private-check", status: "passed" }],
					artifacts: [{ path: "private-artifact" }],
					sessionFile: "private-session-file",
				},
			],
		},
	]);
	expect(rows).toHaveLength(2);
	expect(rows[0]?.processSteps?.slice(0, 2)).toEqual(recallSteps(recall));
	expect(rows[0]?.processSteps?.find((step) => step.kind === "thinking")).toMatchObject({
		label: "思考过程",
		detail: "核对配置 Bearer [REDACTED]",
	});
	expect(rows[0]?.processSteps?.at(-1)).toMatchObject({
		id: "t",
		status: "error",
		detail: "notes/agenda.md\n读取文件失败，请检查输入和访问权限。",
	});
	expect(rows[1]?.subagentHandoff).toMatchObject({
		childSessionId: "child",
		task: "核对资料",
		verdict: "pass",
		checkCount: 1,
		artifactCount: 1,
	});
	const serialized = JSON.stringify(rows);
	expect(serialized).not.toContain("secret_token_123");
	expect(serialized).not.toContain("private-");
});
it("updates one tool id across lifecycle states", () => {
	expect(toolStep("a", "read", "running").id).toBe(toolStep("a", "read", "done").id);
});
it("rejects missing workspaces and unselected paths", async () => {
	await expect(requireDirectory(ctx, join(tmpdir(), "missing-s34-workspace"))).rejects.toMatchObject({
		code: "WORKSPACE_UNAVAILABLE",
	});
	await expect(conversationFiles(ctx).validate(["unselected"])).rejects.toMatchObject({
		code: "ATTACHMENT_UNREADABLE",
	});
});

it("formats Laya and Jev route details across engines, domains, confidence and named skills", () => {
	expect(
		formatRouteDetail({
			engine: "laya-local",
			source: "jev",
			domains: ["literature-web", "bio-databases"],
			confidence: 0.86,
			named: [],
			text: "private",
		}),
	).toBe("Laya 本地路由 · 命中：文献检索、生物数据库（置信度 86%）");
	expect(
		formatRouteDetail({
			engine: "hosted-jev",
			source: "jev",
			domains: ["single-cell-omics", "proteomics", "custom-domain"],
			confidence: 0.924,
			named: ["pubmed", "uniprot"],
			text: "",
		}),
	).toBe("云端 Jev 路由 · 命中：单细胞组学、蛋白质组、custom-domain（置信度 92%） · 点名：pubmed、uniprot");
	expect(
		formatRouteDetail({
			source: "named",
			domains: [],
			confidence: 1,
			named: ["nature-figure"],
			text: "",
		}),
	).toBe("显式指定技能 · 命中：通用科研（置信度 100%） · 点名：nature-figure");
	expect(
		formatRouteDetail({
			source: "rule",
			domains: ["writing-review", "stats-ml", "knowledge-base", "data-compute"],
			confidence: 0.5,
			named: [],
			text: "",
		}),
	).toBe("规则快速路由 · 命中：写作审稿、统计与机器学习、知识库、数据计算（置信度 50%）");
	expect(
		formatRouteDetail({
			source: "jev",
			domains: [
				"genomics",
				"research-planning",
				"figures-presentation",
				"structural-bio",
				"drug-discovery",
				"clinical-epidemiology",
				"lab-protocols",
			],
			confidence: Number.NaN,
			named: [],
			text: "",
		}),
	).toBe("Jev 智能路由 · 命中：基因组学、研究规划、图表展示、结构生物学、药物研发、临床流病、实验方案");
});

it("surfaces tool-call truncation and format diagnostics in modelErrorStep", () => {
	const truncatedDetail = "单次工具调用内容过长被截断，请发「继续」让助手分段写入。";
	const malformedDetail = "模型返回的工具调用格式异常，请点「重试」或发「继续」恢复。";
	for (const raw of [
		"单次工具调用内容过长被截断",
		"truncated_pi_tool: write",
		"stop_reason: max_tokens",
		"hit MAX TOKENS",
	]) {
		expect(modelErrorStep(raw)).toEqual({ ...modelError, detail: truncatedDetail });
	}
	for (const raw of ["模型返回的工具调用格式异常", "invalid_pi_tool payload", "Malformed Tool call"]) {
		expect(modelErrorStep(raw)).toEqual({ ...modelError, detail: malformedDetail });
	}
	expect(modelErrorStep("unknown upstream failure")).toEqual(modelError);
	const rows = mapSessionMessages([
		{
			role: "assistant",
			text: "",
			thinking: "",
			tools: [],
			images: [],
			timestamp: 1,
			stopReason: "error",
			errorMessage: "truncated_pi_tool",
		},
	]);
	expect(rows[0]?.processSteps?.[0]).toEqual({ ...modelError, detail: truncatedDetail });
});

it("maps internal child wakeup user messages to clean system notices without affecting normal user messages", () => {
	const user = (text: string, timestamp: number) => ({
		role: "user" as const,
		text,
		thinking: "",
		tools: [],
		images: [],
		timestamp,
	});
	const rows = mapSessionMessages([
		user("普通用户消息", 1),
		user("Child run run-abc_123 settled with outcome succeeded.\nbot: analysis\nSummary...", 2),
		user("Child run run-fail1 settled with outcome failed.\nboom", 3),
		user("Child run run-blk1 settled with outcome blocked.\nwait", 4),
		user("Child run run-can1 settled with outcome cancelled.\nstop", 5),
	]);
	expect(rows).toEqual([
		{ id: "msg_0_1", role: "user", content: "普通用户消息", createdAt: 1 },
		{
			id: "msg_1_2",
			role: "system",
			content: "子助手回执已送达（run-abc_123 · 已完成），已自动唤醒主助手汇总",
			createdAt: 2,
		},
		{
			id: "msg_2_3",
			role: "system",
			content: "子助手回执已送达（run-fail1 · 执行失败），已自动唤醒主助手汇总",
			createdAt: 3,
		},
		{
			id: "msg_3_4",
			role: "system",
			content: "子助手回执已送达（run-blk1 · 等待输入），已自动唤醒主助手汇总",
			createdAt: 4,
		},
		{
			id: "msg_4_5",
			role: "system",
			content: "子助手回执已送达（run-can1 · 已取消），已自动唤醒主助手汇总",
			createdAt: 5,
		},
	]);
});

it("filters noisy commands, deduplicates recall titles, and keeps sourceCount equal to sources.length", () => {
	const steps = recallSteps({
		durableCount: 3,
		observationCount: 2,
		knowledgeCount: 3,
		memoryTitles: [
			"实验记录",
			"python3 script.py",
			"chmod +x run.sh",
			"cd /tmp && ls",
			"```bash\necho hi\n```",
			"实验记录",
			"绘图口径",
		],
		knowledgeItems: [
			{ title: "质控标准", path: "notes/qc.md" },
			{ title: "质控标准", path: "notes/qc.md" },
			{ title: "分析流程", path: "notes/pipeline.md" },
		],
	});
	expect(steps).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "召回记忆",
			status: "done",
			sourceCount: 2,
			sources: [{ title: "实验记录" }, { title: "绘图口径" }],
		},
		{
			id: "knowledge",
			kind: "knowledge",
			label: "读取知识库",
			status: "done",
			sourceCount: 2,
			sources: [
				{ title: "质控标准", path: "notes/qc.md" },
				{ title: "分析流程", path: "notes/pipeline.md" },
			],
		},
	]);

	// When all memory titles are raw shell commands or code blocks, omit the memory step completely.
	expect(
		recallSteps({
			durableCount: 0,
			observationCount: 2,
			knowledgeCount: 0,
			memoryTitles: ["python3 script.py", "chmod +x run.sh"],
			knowledgeItems: [],
		}),
	).toEqual([]);

	// Count-only recall without titles retains the aggregate count for backwards compatibility.
	expect(
		recallSteps({
			durableCount: 2,
			observationCount: 1,
			knowledgeCount: 0,
			memoryTitles: [],
			knowledgeItems: [],
		}),
	).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "召回记忆",
			status: "done",
			sourceCount: 3,
			sources: [],
		},
	]);
});
