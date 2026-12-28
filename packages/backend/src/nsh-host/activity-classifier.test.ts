import type {
	SessionEvent,
	SessionMeta,
	AskRequest as SharedAskRequest,
	PermissionRequest as SharedPermissionRequest,
	PermissionResolved as SharedPermissionResolved,
} from "@drone/shared";
import { describe, expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { classifyToolActivity, SessionActivityTracker } from "./activity-classifier";
import { bridgeBackendEvents } from "./events-bridge";
import { createSessionHandlers } from "./handlers/sessions";
import type { DroneEvent, NshHostContext, SessionActivityKind, SessionSummary } from "./types";

const DOMAIN_CASES: ReadonlyArray<readonly [string, SessionActivityKind, string]> = [
	["codemode", "python", "运行 Python 分析"],
	["ssh_exec", "compute", "远端集群执行"],
	["compute_submit", "compute", "远端集群执行"],
	["slurm_status", "compute", "远端集群执行"],
	["pubmed_search", "literature", "检索与核验文献"],
	["mcp__openalex__works", "literature", "检索与核验文献"],
	["biorxiv_fetch", "literature", "检索与核验文献"],
	["arxiv_query", "literature", "检索与核验文献"],
	["citation_check", "literature", "检索与核验文献"],
	["literature_review", "literature", "检索与核验文献"],
	["web_search", "web", "联网检索资料"],
	["web_fetch", "web", "联网检索资料"],
	["fetch", "web", "联网检索资料"],
	["playwright_navigate", "web", "联网检索资料"],
	["browser_click", "web", "联网检索资料"],
	["read", "files", "读写研究文件"],
	["write", "files", "读写研究文件"],
	["edit", "files", "读写研究文件"],
	["grep", "files", "读写研究文件"],
	["find", "files", "读写研究文件"],
	["glob", "files", "读写研究文件"],
	["ls", "files", "读写研究文件"],
	["deliver_files", "files", "读写研究文件"],
	["memory_search", "knowledge", "读写记忆与知识库"],
	["research_read_knowledge", "knowledge", "读写记忆与知识库"],
	["knowledge_write", "knowledge", "读写记忆与知识库"],
	["recall_notes", "knowledge", "读写记忆与知识库"],
	["show_image", "visual", "生成图表与演示"],
	["slide_build", "visual", "生成图表与演示"],
	["chart_render", "visual", "生成图表与演示"],
	["plot_volcano", "visual", "生成图表与演示"],
	["subagent_dispatch", "subagent", "子助手协作中"],
	["research_plan_update", "subagent", "子助手协作中"],
	["delegate_task", "subagent", "子助手协作中"],
	["bot_handoff", "subagent", "子助手协作中"],
	["mcp__github__list_issues", "mcp", "调用外部工具"],
	["agent-desktop", "mcp", "调用外部工具"],
	["computer-use", "mcp", "调用外部工具"],
	["custom_secret_tool_xyz", "terminal", "执行工具"],
];

function createBridgeAndSessionFixture() {
	let onEventCb: ((sessionId: string, event: SessionEvent) => void) | undefined;
	let onAskReqCb: ((req: SharedAskRequest) => void) | undefined;
	let onAskResCb: ((res: { sessionId: string; requestId: string }) => void) | undefined;
	let onPermReqCb: ((req: SharedPermissionRequest) => void) | undefined;
	let onPermResCb: ((res: SharedPermissionResolved) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const tracker = new SessionActivityTracker();
	const metas: SessionMeta[] = [
		{
			sessionId: "s1",
			name: "Demo",
			cwd: "/tmp/demo",
			createdAt: 100,
			modifiedAt: 200,
			messageCount: 1,
			active: true,
		},
	];
	const bind =
		<T>(assign: (fn: T) => void) =>
		(fn: T) => {
			assign(fn);
			return () => undefined;
		};
	const backend = {
		sessions: {
			onEvent: bind<(sessionId: string, event: SessionEvent) => void>((fn) => {
				onEventCb = fn;
			}),
			onAskRequest: bind<(req: SharedAskRequest) => void>((fn) => {
				onAskReqCb = fn;
			}),
			onAskResolved: bind<(res: { sessionId: string; requestId: string }) => void>((fn) => {
				onAskResCb = fn;
			}),
			listAllSessions: async () => metas,
			listActiveSessionRuntime: () => [{ sessionId: "s1", streaming: true }],
			listArchivedSessionIds: async () => [],
			deleteSession: async (id: string) => {
				const idx = metas.findIndex((m) => m.sessionId === id);
				if (idx >= 0) metas.splice(idx, 1);
			},
		},
		approvals: {
			onRequest: bind<(req: SharedPermissionRequest) => void>((fn) => {
				onPermReqCb = fn;
			}),
			onResolved: bind<(res: SharedPermissionResolved) => void>((fn) => {
				onPermResCb = fn;
			}),
		},
	} as unknown as Partial<BackendServices>;

	const detach = bridgeBackendEvents(backend, (ev) => emitted.push(ev), new Map(), tracker);
	const ctx: NshHostContext = {
		backend,
		agentDir: "/tmp/agent",
		defaultCwd: "/tmp/demo",
		workspaceRoots: new Set(["/tmp/demo"]),
		emitEvent: (ev) => emitted.push(ev),
		activityTracker: tracker,
	};
	return {
		tracker,
		handlers: createSessionHandlers(ctx),
		detach,
		emitEvent: (sid: string, ev: SessionEvent) => onEventCb?.(sid, ev),
		emitAskReq: (req: SharedAskRequest) => onAskReqCb?.(req),
		emitAskRes: (res: { sessionId: string; requestId: string }) => onAskResCb?.(res),
		emitPermReq: (req: SharedPermissionRequest) => onPermReqCb?.(req),
		emitPermRes: (res: SharedPermissionResolved) => onPermResCb?.(res),
		toolStages: () =>
			emitted.filter((e): e is Extract<DroneEvent, { type: "tool_stage" }> => e.type === "tool_stage"),
	};
}

describe("classifyToolActivity", () => {
	it("classifies shell commands while stripping env vars, preambles, wrappers and leaking zero args", () => {
		const py = classifyToolActivity("bash", {
			command:
				"API_KEY=secret_tok_99 cd /tmp/private_proj && sudo -u root python3 /Users/alice/run.py --token=xyz",
		});
		expect(py).toEqual({ kind: "python", label: "运行 Python 分析" });
		expect(py.label).not.toMatch(/API_KEY|secret|\/tmp|alice|token|run\.py/i);
		expect(classifyToolActivity("bash", { command: "env FOO='bar baz' uv run pytest tests/" })).toEqual({
			kind: "python",
			label: "运行 Python 分析",
		});
		expect(classifyToolActivity("powershell", { command: "C:\\Python311\\python.exe script.py" }).kind).toBe(
			"python",
		);
		expect(classifyToolActivity("bash", { command: "timeout 60s Rscript /secret/path/deseq2.R" })).toEqual({
			kind: "r_lang",
			label: "运行 R 统计脚本",
		});
		expect(classifyToolActivity("bash", { command: "R CMD BATCH analysis.R" }).kind).toBe("r_lang");
		expect(classifyToolActivity("bash", { command: "quarto render report.Rmd" }).kind).toBe("r_lang");
		expect(classifyToolActivity("bash", { command: "ssh alice@hpc.internal squeue" })).toEqual({
			kind: "compute",
			label: "远端集群执行",
		});
		expect(classifyToolActivity("bash", { command: "sbatch --account=secret job.slurm" }).kind).toBe(
			"compute",
		);
		expect(classifyToolActivity("bash", { command: "docker run --rm alpine echo hi" }).kind).toBe("compute");
		expect(classifyToolActivity("bash", { command: "git status --short" })).toEqual({
			kind: "terminal",
			label: "执行终端命令",
		});
	});

	it("classifies all domain tool families and falls back safely for unknown tools", () => {
		for (const [tool, kind, label] of DOMAIN_CASES) {
			const res = classifyToolActivity(tool, { secret: "DO_NOT_LEAK" });
			expect(res).toEqual({ kind, label });
			expect(res.label).not.toContain("DO_NOT_LEAK");
			expect(res.label).not.toContain("custom_secret_tool_xyz");
		}
		const doneKind: SessionActivityKind = "done";
		expect(doneKind).toBe("done");
	});
});

describe("SessionActivityTracker", () => {
	it("tracks parallel tools, concurrent waits, thinking preservation, errors, and cleanup", () => {
		let clock = 1000;
		const tracker = new SessionActivityTracker({ now: () => ++clock });
		expect(tracker.onTurnStart("s1")).toMatchObject({ kind: "thinking", label: "深度思考中" });
		expect(tracker.onToolStart("s1", "bash", { command: "python3 a.py" }, "c1").kind).toBe("python");
		expect(tracker.onToolStart("s1", "pubmed_search", {}, "c2").kind).toBe("literature");

		tracker.onWaitingUser("s1", "perm-1");
		tracker.onWaitingUser("s1", "ask-1");
		expect(tracker.get("s1")).toMatchObject({ kind: "waiting_user", label: "等待你的确认" });
		expect(tracker.onThinking("s1").kind).toBe("waiting_user");
		expect(tracker.onTurnStart("s1").kind).toBe("waiting_user");
		expect(tracker.onWaitingUserResolved("s1", "perm-1")?.kind).toBe("waiting_user");
		expect(tracker.onWaitingUserResolved("s1", "ask-1")?.kind).toBe("literature");

		expect(tracker.onToolEnd("s1", "c2")?.kind).toBe("python");
		expect(tracker.onToolEnd("s1", "c1")?.kind).toBe("thinking");
		expect(tracker.onError("s1")).toMatchObject({ kind: "error", label: "执行出错" });
		tracker.onTurnEnd("s1");
		expect(tracker.get("s1")).toBeUndefined();

		tracker.onWaitingUser("s2", "w1");
		tracker.clearSession("s2");
		expect(tracker.get("s2")).toBeUndefined();
	});
});

describe("NSH host bridge and sessions projection integration", () => {
	it("attaches activity metadata on tool_stage and projects liveActivity in sessions.list", async () => {
		const fx = createBridgeAndSessionFixture();
		fx.emitEvent("s1", { type: "agent_start" });
		fx.emitEvent("s1", {
			type: "tool_execution_start",
			toolCallId: "tc1",
			toolName: "bash",
			args: { command: "API_KEY=secret python3 train.py" },
		} as SessionEvent);
		expect(fx.toolStages().at(-1)).toMatchObject({
			activityKind: "python",
			activityLabel: "运行 Python 分析",
		});
		const listed = (await fx.handlers["sessions.list"]?.()) as SessionSummary[];
		expect(listed[0]?.liveActivity).toMatchObject({ kind: "python", label: "运行 Python 分析" });
		await fx.handlers["sessions.delete"]?.("s1");
		expect(fx.tracker.get("s1")).toBeUndefined();
		fx.detach();
	});

	it("tracks concurrent permission/ask waits and subagent blocked states", () => {
		const fx = createBridgeAndSessionFixture();
		fx.emitEvent("s1", {
			type: "tool_execution_start",
			toolCallId: "tc1",
			toolName: "bash",
			args: { command: "python3 train.py" },
		} as SessionEvent);
		fx.emitPermReq({ id: "p1", sessionId: "s1", title: "Run", kind: "command" } as SharedPermissionRequest);
		expect(fx.toolStages().at(-1)).toMatchObject({
			activityKind: "waiting_user",
			activityLabel: "等待你的确认",
		});
		fx.emitAskReq({
			id: "a1",
			sessionId: "s1",
			toolCallId: "tc-ask",
			questions: [{ id: "q1", label: "Pick", prompt: "Pick", options: [], type: "single", required: true }],
		});
		fx.emitPermRes({ sessionId: "s1", requestId: "p1", answered: true, answer: "allow" });
		expect(fx.tracker.get("s1")?.kind).toBe("waiting_user");
		fx.emitAskRes({ sessionId: "s1", requestId: "a1" });
		expect(fx.tracker.get("s1")?.kind).toBe("python");
		fx.emitEvent("s1", {
			type: "subagent_lifecycle",
			runId: "r1",
			dispatchId: "d1",
			parentSessionId: "s1",
			childSessionId: "child1",
			botName: "analysis",
			lifecycleState: "blocked",
			revision: 1,
			resumable: true,
		} as SessionEvent);
		expect(fx.tracker.get("s1")?.kind).toBe("waiting_user");
		fx.emitEvent("s1", {
			type: "subagent_lifecycle",
			runId: "r1",
			dispatchId: "d1",
			parentSessionId: "s1",
			childSessionId: "child1",
			botName: "analysis",
			lifecycleState: "running",
			revision: 2,
			resumable: true,
		} as SessionEvent);
		expect(fx.tracker.get("s1")?.kind).toBe("python");
		fx.detach();
	});
});
