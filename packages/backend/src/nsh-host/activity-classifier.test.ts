import type {
	SessionEvent,
	SessionMeta,
	AskRequest as SharedAskRequest,
	PermissionRequest as SharedPermissionRequest,
	PermissionResolved as SharedPermissionResolved,
} from "@drone/shared";
import { describe, expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { ApprovalService } from "../services/approvals";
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
	const cbs: {
		event?: (sid: string, ev: SessionEvent) => void;
		askReq?: (req: SharedAskRequest) => void;
		askRes?: (res: { sessionId: string; requestId: string }) => void;
		permReq?: (req: SharedPermissionRequest) => void;
		permRes?: (res: SharedPermissionResolved) => void;
	} = {};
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
		<K extends keyof typeof cbs>(key: K) =>
		(fn: NonNullable<(typeof cbs)[K]>) => {
			cbs[key] = fn;
			return () => undefined;
		};
	const backend = {
		sessions: {
			onEvent: bind("event"),
			onAskRequest: bind("askReq"),
			onAskResolved: bind("askRes"),
			listAllSessions: async () => metas,
			listActiveSessionRuntime: () => [{ sessionId: "s1", streaming: true }],
			listArchivedSessionIds: async () => [],
			deleteSession: async (id: string) => {
				const idx = metas.findIndex((m) => m.sessionId === id);
				if (idx >= 0) metas.splice(idx, 1);
			},
		},
		approvals: { onRequest: bind("permReq"), onResolved: bind("permRes") },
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
		emitEvent: (sid: string, ev: SessionEvent) => cbs.event?.(sid, ev),
		emitAskReq: (req: SharedAskRequest) => cbs.askReq?.(req),
		emitAskRes: (res: { sessionId: string; requestId: string }) => cbs.askRes?.(res),
		emitPermReq: (req: SharedPermissionRequest) => cbs.permReq?.(req),
		emitPermRes: (res: SharedPermissionResolved) => cbs.permRes?.(res),
		toolStages: () =>
			emitted.filter((e): e is Extract<DroneEvent, { type: "tool_stage" }> => e.type === "tool_stage"),
	};
}

const toolStartEv = (toolCallId: string, toolName: string, args: unknown = {}): SessionEvent =>
	({ type: "tool_execution_start", toolCallId, toolName, args }) as SessionEvent;
const permReq = (id: string, sessionId: string): SharedPermissionRequest =>
	({ id, sessionId, title: "Run", kind: "command" }) as SharedPermissionRequest;
const askReq = (id: string, sessionId: string): SharedAskRequest => ({
	id,
	sessionId,
	toolCallId: "tc-ask",
	questions: [{ id: "q1", label: "Pick", prompt: "Pick", options: [], type: "single", required: true }],
});
const lifecycleEv = (
	parentSessionId: string,
	childSessionId: string,
	lifecycleState: "blocked" | "running" | "completed",
	revision = 1,
): SessionEvent =>
	({
		type: "subagent_lifecycle",
		runId: "r1",
		dispatchId: "d1",
		parentSessionId,
		childSessionId,
		botName: "analysis",
		lifecycleState,
		revision,
		resumable: lifecycleState !== "completed",
	}) as SessionEvent;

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

	it("handles quoted delimiters, comments, wrapper bool flags, and resists ReDoS without leaking", () => {
		expect(
			classifyToolActivity("bash", {
				command: `OPENAI_API_KEY="sk-abc;123\\"&&secret" env -i TOKEN='x&&y;z' python3 /secret/train.py`,
			}),
		).toEqual({ kind: "python", label: "运行 Python 分析" });
		expect(classifyToolActivity("bash", { command: 'SECRET="a;python3" echo hi' })).toEqual({
			kind: "terminal",
			label: "执行终端命令",
		});
		expect(classifyToolActivity("bash", { command: "sudo -n python3 /secret/run.py" }).kind).toBe("python");
		expect(classifyToolActivity("bash", { command: "sudo -i Rscript /secret/run.R" }).kind).toBe("r_lang");
		expect(
			classifyToolActivity("bash", { command: "# don't leak secret\n(cd /priv && python3 run.py)" }),
		).toEqual({
			kind: "python",
			label: "运行 Python 分析",
		});
		const start = Date.now();
		const hugeCmd = `SECRET="${"\\".repeat(50_000)} ${"a".repeat(50_000)}`;
		const hugeRes = classifyToolActivity("bash", { command: hugeCmd });
		const hugeTool = classifyToolActivity("__research_".repeat(5_000), { token: "SECRET_VAL" });
		expect(Date.now() - start).toBeLessThan(200);
		expect(hugeRes).toEqual({ kind: "terminal", label: "执行终端命令" });
		expect(hugeTool).toEqual({ kind: "terminal", label: "执行工具" });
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
		fx.emitEvent("s1", toolStartEv("tc1", "bash", { command: "API_KEY=secret python3 train.py" }));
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
		fx.emitEvent("s1", toolStartEv("tc1", "bash", { command: "python3 train.py" }));
		fx.emitPermReq(permReq("p1", "s1"));
		expect(fx.toolStages().at(-1)).toMatchObject({
			activityKind: "waiting_user",
			activityLabel: "等待你的确认",
		});
		fx.emitAskReq(askReq("a1", "s1"));
		fx.emitPermRes({ sessionId: "s1", requestId: "p1", answered: true, answer: "allow" });
		expect(fx.tracker.get("s1")?.kind).toBe("waiting_user");
		fx.emitAskRes({ sessionId: "s1", requestId: "a1" });
		expect(fx.tracker.get("s1")?.kind).toBe("python");
		fx.emitEvent("s1", lifecycleEv("s1", "child1", "blocked", 1));
		expect(fx.tracker.get("s1")?.kind).toBe("waiting_user");
		fx.emitEvent("s1", lifecycleEv("s1", "child1", "running", 2));
		expect(fx.tracker.get("s1")?.kind).toBe("python");
		fx.detach();
	});
});

describe("NSH host bridge adversarial wait, cascade, and lifecycle regressions", () => {
	it("preserves waiting_user when parallel tools start and isolates ask/perm IDs", () => {
		const fx = createBridgeAndSessionFixture();
		fx.emitEvent("s1", { type: "agent_start" });
		fx.emitEvent("s1", toolStartEv("tc1", "bash", { command: "python3 train.py" }));
		fx.emitPermReq(permReq("dup-1", "s1"));
		fx.emitAskReq(askReq("dup-1", "s1"));
		fx.emitEvent("s1", toolStartEv("tc2", "read", { path: "/secret/file.csv" }));
		expect(fx.toolStages().at(-1)).toMatchObject({
			activityKind: "waiting_user",
			activityLabel: "等待你的确认",
		});
		fx.emitPermRes({ sessionId: "s1", requestId: "dup-1", answered: true, answer: "allow" });
		expect(fx.tracker.get("s1")?.kind).toBe("waiting_user");
		fx.emitAskRes({ sessionId: "s1", requestId: "dup-1" });
		expect(fx.tracker.get("s1")?.kind).toBe("files");
		fx.detach();
	});

	it("releases all 9 concurrent approvals symmetrically on allowSession cascade", async () => {
		const approvals = new ApprovalService();
		const gate = approvals.createGate();
		gate.bindSession("s-cascade");
		approvals.register("s-cascade", gate);
		const tracker = new SessionActivityTracker();
		let onEv: ((sid: string, ev: SessionEvent) => void) | undefined;
		const emitted: DroneEvent[] = [];
		const detach = bridgeBackendEvents(
			{
				approvals,
				sessions: {
					onEvent: (fn: (sid: string, ev: SessionEvent) => void) => {
						onEv = fn;
						return () => undefined;
					},
				},
			} as unknown as Partial<BackendServices>,
			(ev) => emitted.push(ev),
			new Map(),
			tracker,
		);
		onEv?.("s-cascade", toolStartEv("mc1", "mcp__tooluniverse__execute_tool"));
		const waits = Array.from({ length: 9 }, (_, i) =>
			gate.confirm("mcp__tooluniverse__execute_tool", `call ${i}`, { kind: "other", sessionOnly: true }),
		);
		expect(tracker.get("s-cascade")?.kind).toBe("waiting_user");
		approvals.respond(approvals.listPending()[0]?.id ?? "", "allowSession");
		expect(await Promise.all(waits)).toEqual(Array(9).fill(true));
		expect(tracker.get("s-cascade")?.kind).toBe("mcp");
		const stages = emitted.filter(
			(e): e is Extract<DroneEvent, { type: "tool_stage" }> => e.type === "tool_stage",
		);
		expect(stages.at(-1)).toMatchObject({ activityKind: "mcp", activityLabel: "调用外部工具" });
		detach();
		approvals.dispose();
	});
});

describe("NSH host bridge idle wait cleanup and wakeup/retry lifecycle", () => {
	it("cleans up idle/background waits without leaving zombie thinking state", () => {
		const fx = createBridgeAndSessionFixture();
		fx.emitEvent("s-idle", lifecycleEv("s-idle", "c1", "blocked", 1));
		expect(fx.tracker.get("s-idle")?.kind).toBe("waiting_user");
		fx.emitEvent("s-idle", lifecycleEv("s-idle", "c1", "completed", 2));
		expect(fx.tracker.get("s-idle")).toBeUndefined();
		expect(fx.toolStages().at(-1)).toMatchObject({ activityKind: "done", activityLabel: "已完成" });
		fx.emitPermReq(permReq("p-idle", "s-idle"));
		fx.emitPermRes({ sessionId: "s-idle", requestId: "p-idle", answered: false });
		expect(fx.tracker.get("s-idle")).toBeUndefined();
		expect(fx.toolStages().at(-1)).toMatchObject({ activityKind: "done", phase: "done" });
		fx.detach();
	});

	it("syncs proactive message_start, model_wait timeout, and auto_retry recovery", () => {
		const fx = createBridgeAndSessionFixture();
		fx.emitEvent("s1", {
			type: "message_start",
			message: { role: "assistant", content: [], timestamp: 1 } as never,
		});
		expect(fx.toolStages().at(-1)).toMatchObject({ activityKind: "thinking", activityLabel: "深度思考中" });
		fx.emitEvent("s1", {
			type: "model_wait",
			status: "timed-out",
			lastActivityAt: 1,
			timeoutMs: 60000,
		} as SessionEvent);
		expect(fx.toolStages().at(-1)).toMatchObject({
			phase: "error",
			activityKind: "error",
			activityLabel: "执行出错",
		});
		fx.emitEvent("s1", { type: "auto_retry_start", attempt: 1, maxAttempts: 3 } as SessionEvent);
		expect(fx.toolStages().at(-1)).toMatchObject({
			phase: "running",
			activityKind: "thinking",
			activityLabel: "深度思考中",
		});
		fx.detach();
	});
});
