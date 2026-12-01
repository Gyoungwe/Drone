import { HandoffBriefInputSchema, type SessionEvent } from "@drone/shared";
import type {
	AgentToolResult,
	ExtensionContext,
	ModelRuntime,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { confirmBotsForDispatch } from "../../bots/dispatch";
import { launchTasks, requireBriefs } from "../../handoffs/brief";
import { reviewFilesForAll, reviewFilesParam } from "../../handoffs/review-scope";
import { requirePlaybook } from "../../handoffs/work-extras";
import type { PermissionGate } from "../../permissions/gate";
import type { SessionTraces } from "../../session/traces";
import { discoverAgents, findAgent } from "./agents";
import type { ChildGateDeps } from "./child-gate";
import { type NativeChildSessions, runSubagent, type SingleResult } from "./runner";

const MAX_TASKS = 8;
/** 同时在跑的子智能体上限（每个父会话一次派发内）。 */
const SUBAGENT_CONCURRENCY = 1;
const MAX_CONTENT = 50_000;
/** 任务书（派给有编号的 bot 时五项必填非空；scout 与无身份定义不用）。 */
const briefParam = Type.Optional(
	Type.Object(HandoffBriefInputSchema.properties, {
		additionalProperties: false,
		description:
			"Task brief. Required with all five fields non-empty when the agent is a numbered bot; ignored for scout and plain agents.",
	}),
);

/** 派给有工作方案的自带 bot 时点名用哪一份（缺省用它列的第一份）。 */
const playbookParam = Type.Optional(
	Type.String({
		minLength: 1,
		maxLength: 64,
		description: "Playbook of the shipped bot to follow, e.g. literature-close-reading (default: its first)",
	}),
);

const taskSchema = Type.Object({
	agent: Type.String({ minLength: 1, description: "Agent definition name, e.g. scout" }),
	task: Type.String({ minLength: 1, description: "Self-contained task for the subagent" }),
	cwd: Type.Optional(Type.String({ minLength: 1, description: "Optional working directory" })),
	required_tools: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
			maxItems: 16,
			description:
				"Required native tools. Checked against the selected agent before a model starts; never grants missing tools or permissions.",
		}),
	),
	brief: briefParam,
	review_files: reviewFilesParam,
	playbook: playbookParam,
});

/**
 * 拍平为单一 object schema（导出供测试断言）。不能用 Type.Union/Intersect：
 * - openai-completions 路径原样发送 schema，anyOf 顶层无 type:"object"，DeepSeek 直接 400；
 * - anthropic 路径的 convertTools 只保留顶层 properties/required，anyOf 会被剥成空 object，
 *   模型失去参数描述（kimi 断流/参数空洞的诱因）。
 * single / parallel 的互斥约束因此下沉到 execute 运行时校验。
 */
export const subagentParams = Type.Object({
	agent: Type.Optional(
		Type.String({ minLength: 1, description: "Agent definition name, e.g. scout (single run)" }),
	),
	task: Type.Optional(
		Type.String({ minLength: 1, description: "Self-contained task for the subagent (single run)" }),
	),
	cwd: Type.Optional(Type.String({ minLength: 1, description: "Optional working directory" })),
	required_tools: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
			maxItems: 16,
			description:
				"Required native tools. Checked against the selected agent before a model starts; never grants missing tools or permissions.",
		}),
	),
	tasks: Type.Optional(
		Type.Array(taskSchema, {
			minItems: 1,
			maxItems: MAX_TASKS,
			description: `Parallel runs (up to ${MAX_TASKS} tasks); mutually exclusive with agent/task`,
		}),
	),
	brief: briefParam,
	review_files: reviewFilesParam,
	playbook: playbookParam,
	confirmProjectAgents: Type.Optional(Type.Boolean()),
});

export interface MakeSubagentToolDeps extends ChildGateDeps {
	/** 宿主的名册发现（含随包自带 bot）；缺省只读 scout + 用户级 + 项目级。 */
	discover?: typeof discoverAgents;
	nativeChildren?: () => NativeChildSessions | undefined;
	getModelRuntime: () => Promise<ModelRuntime>;
	getSubagentModel: (agentName: string) => Promise<string | undefined>;
	gate: PermissionGate;
	traces: SessionTraces;
	/** 把运行中子会话事件转发给桌面会话订阅方。 */
	onEvent?: (sessionId: string, event: SessionEvent) => void;
	registerLiveChild?: (
		sessionId: string,
		control: {
			steer: (message: string, mode?: "steer" | "followUp") => Promise<void>;
			reply: (requestId: string, message: string) => boolean;
		},
	) => () => void;
}

interface SubagentDetails {
	mode: "single" | "parallel";
	results: SingleResult[];
}

function truncate(text: string): string {
	return text.length <= MAX_CONTENT ? text : `${text.slice(0, MAX_CONTENT)}\n[truncated]`;
}

function partialResult(
	mode: SubagentDetails["mode"],
	results: SingleResult[],
): AgentToolResult<SubagentDetails> {
	return {
		content: [{ type: "text", text: "Subagent tasks are running..." }],
		details: { mode, results: results.map((result) => ({ ...result, usage: { ...result.usage } })) },
	};
}

async function withConcurrency<T>(
	items: T[],
	limit: number,
	worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const consume = async () => {
		while (cursor < items.length) {
			const index = cursor++;
			const item = items[index];
			if (item === undefined) return;
			await worker(item, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, consume));
}

function isFailed(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.error != null;
}

function contentForResults(results: SingleResult[], mode: SubagentDetails["mode"]): string {
	if (mode === "single") {
		const result = results[0];
		if (!result) return "";
		// 失败必须让模型看到诊断（spec §6：失败 = isError + 诊断）——空 content 会被当成「成功但无输出」
		if (isFailed(result)) return `Subagent ${result.agent} failed: ${result.error ?? "aborted"}`;
		return truncate(result.content ?? "");
	}
	return truncate(
		results
			.map((result, index) => {
				const header = `## ${index + 1}. ${result.agent}`;
				// 每任务独立截断，防单个超长输出挤掉其他任务（对齐官方 example 的 per-task cap）
				const body = result.error ? `Error: ${result.error}` : (result.content ?? "");
				return `${header}\n${truncate(body)}`;
			})
			.join("\n\n"),
	);
}

/**
 * 收尾组装工具结果（纯函数，可单测）：single 任一失败 / parallel 全败 → isError。
 * parallel 部分失败不置 isError（各任务 Error 行已在 content 里，模型可自行消化）。
 */
export function finalizeSubagentResult(
	mode: SubagentDetails["mode"],
	results: SingleResult[],
): AgentToolResult<SubagentDetails> {
	const anyFailed = results.some(isFailed);
	const allFailed = results.length > 0 && results.every(isFailed);
	const isError = mode === "single" ? anyFailed : allFailed;
	return {
		content: [{ type: "text", text: contentForResults(results, mode) }],
		details: { mode, results },
		...(isError ? { isError: true } : {}),
	};
}

async function confirmProjectAgents(
	ctx: ExtensionContext,
	shouldConfirm: boolean,
	agents: Array<{ name: string; source: string }>,
): Promise<void> {
	const projectNames = [
		...new Set(agents.filter((agent) => agent.source === "project").map((agent) => agent.name)),
	];
	if (!shouldConfirm || projectNames.length === 0 || !ctx.hasUI) return;
	const allowed = await ctx.ui.confirm(
		"Allow project subagent definitions?",
		`This project provides subagent definitions: ${projectNames.join(", ")}. Their instructions will be executed in isolated sessions.`,
	);
	if (!allowed) throw new Error("Project subagent definitions were not approved");
}

/** 内置进程内 subagent 工具：single + bounded parallel，子会话深度固定为 1。 */
export function makeSubagentTool(deps: MakeSubagentToolDeps): ToolDefinition {
	return {
		name: "subagent",
		label: "Subagent",
		description:
			"Delegate a self-contained read-only or project-scoped task to an isolated subagent session. Use {agent, task} for one run or {tasks:[{agent, task}, ...]} for batched exploration (up to 8 tasks, run one at a time). Built-in scout is read-only and has no shell: do not assign CLI, installation or data-processing commands to it. Declare required_tools for executable tasks; the host rejects unavailable requirements without starting a model. Numbered bots also need a brief {goal, scope, acceptance, verification, deliverables}, all non-empty, and hand back a handoff_report. To have analysis results reviewed, give the review bot their paths in review_files. Name the playbook a shipped bot should follow in playbook. Knowledge specialist identities use research_delegate_knowledge and its scoped broker instead of this tool. More agents may be defined in ~/.pi/agent/agents/. The subagent returns only its final conclusion while its full session remains available from the result card.",
		parameters: subagentParams,
		execute: async (
			toolCallId,
			rawParams,
			signal,
			onUpdate,
			ctx,
		): Promise<AgentToolResult<SubagentDetails>> => {
			void toolCallId;
			const params = rawParams as Static<typeof subagentParams>;
			// 原 Union 的互斥约束运行时兜底：tasks 非空 → parallel，否则 agent+task 必填；任务书随各条带回
			const tasks = launchTasks(params);
			const mode: SubagentDetails["mode"] = tasks.length > 1 ? "parallel" : "single";
			const shouldConfirm = params.confirmProjectAgents !== false;
			const projectTrusted = ctx.isProjectTrusted();
			const attempts = new Map<string, number>();
			const parentSessionId = ctx.sessionManager.getSessionId();
			const definitions = await Promise.all(
				tasks.map(async (task) => {
					const cwd = task.cwd ?? ctx.cwd;
					const agents = await (deps.discover ?? discoverAgents)(cwd, { projectTrusted });
					return { task, cwd, agents, agent: findAgent(agents, task.agent) };
				}),
			);
			// Before any model starts: numbered bots need a full brief; invalid / draft / conflicting bots are
			// refused and unconfirmed ones confirmed.
			const briefs = requireBriefs(definitions);
			for (const { agent, task } of definitions) requirePlaybook(agent, task.playbook);
			const reviewFiles = await reviewFilesForAll(definitions, deps.bots?.runs.handoffs);
			const confirmed = await confirmBotsForDispatch(
				definitions.map(({ agent }) => agent),
				deps,
			);
			await confirmProjectAgents(
				ctx,
				shouldConfirm,
				definitions.map(({ agent }) => agent).filter((agent) => !confirmed.has(agent)),
			);

			// 固定槽位：结果按请求顺序归位（完成顺序不定），模型看到的结果顺序与请求一致
			const slots: Array<SingleResult | undefined> = new Array(definitions.length);
			const filled = () => slots.filter((slot): slot is SingleResult => slot !== undefined);
			const emit = () => onUpdate?.(partialResult(mode, filled()));
			await withConcurrency(definitions, SUBAGENT_CONCURRENCY, async ({ task, cwd, agent }, index) => {
				const attemptKey = `${parentSessionId}/${agent.name}/${task.task}`;
				const attempt = (attempts.get(attemptKey) ?? 0) + 1;
				attempts.set(attemptKey, attempt);
				let result: SingleResult;
				try {
					result = await runSubagent(deps, {
						agent,
						task: task.task,
						...(briefs[index] ? { brief: briefs[index] } : {}),
						...(reviewFiles[index] ? { reviewFiles: reviewFiles[index] } : {}),
						...(task.playbook ? { playbook: task.playbook } : {}),
						requiredTools: task.required_tools,
						cwd,
						projectTrusted,
						model: ctx.model,
						parentSessionId,
						attempt,
						signal,
						onProgress: (progress) => {
							slots[index] = progress;
							emit();
						},
					});
				} catch (error) {
					result = {
						agent: agent.name,
						task: task.task,
						exitCode: 1,
						error: error instanceof Error ? error.message : String(error),
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							cost: 0,
							totalTokens: { tokens: 0 },
						},
						artifactPaths: {},
					};
				}
				slots[index] = result;
				emit();
			});
			const results = filled();
			return finalizeSubagentResult(mode, results);
		},
	};
}
