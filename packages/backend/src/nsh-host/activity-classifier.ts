import type { SessionEvent } from "@drone/shared";
import type { BridgeTraceEvent } from "./events-bridge-heartbeat";
import type { SessionActivityKind, SessionLiveActivity } from "./types";

const MAX_TRACKED_SESSIONS = 256;
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const PREAMBLE_RE = /^(?:cd|export|set|unset|pushd|popd|source|\.)$/;
const WRAPPER_RE = /^(?:sudo|env|time|nice|nohup|command|exec|timeout|stdbuf)$/;
const VALUE_FLAG_RE = /^-[ugnskeoiC]$/;
const PY_CMD_RE = /^(?:python3?(?:\.\d+)*|pytest|uv|pip3?|jupyter|conda|mamba|ipython)$/;
const R_CMD_RE = /^(?:rscript|r)$/;
const HPC_CMD_RE = /^(?:ssh|scp|rsync|sbatch|squeue|scancel|srun|docker|apptainer|singularity)$/;
const FILE_TOOL_RE = /^(?:read|write|edit|grep|find|glob|ls|deliver_files)$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)/;
const R_EXT_RE = /(?:^|[\s"'=/\\])[^\s"'=/\\]+\.(?:R|Rmd)(?=[\s"'|;&)]|$)/;
const DOMAIN_RULES: ReadonlyArray<readonly [RegExp, SessionActivityKind]> = [
	[/^agent[-_]desktop$|computer[-_]use/, "mcp"],
	[/(?:^|__)(?:ssh|compute|slurm)/, "compute"],
	[/(?:^|__)(?:pubmed|openalex|biorxiv|arxiv|citation|literature)/, "literature"],
	[/(?:^|__)(?:playwright|browser|web_search|web_fetch|fetch\b)/, "web"],
	[FILE_TOOL_RE, "files"],
	[/(?:^|__)(?:memory_|knowledge_|recall|research_[a-z0-9_]*_knowledge)/, "knowledge"],
	[/(?:^|__)(?:show_image|slide_|chart|plot)/, "visual"],
	[/(?:^|__)(?:subagent|research_plan|delegate|bot_)/, "subagent"],
	[/^mcp__/, "mcp"],
];
const LABELS: Readonly<Record<SessionActivityKind, string>> = {
	thinking: "深度思考中",
	terminal: "执行终端命令",
	python: "运行 Python 分析",
	r_lang: "运行 R 统计脚本",
	compute: "远端集群执行",
	literature: "检索与核验文献",
	web: "联网检索资料",
	files: "读写研究文件",
	knowledge: "读写记忆与知识库",
	visual: "生成图表与演示",
	subagent: "子助手协作中",
	mcp: "调用外部工具",
	waiting_user: "等待你的确认",
	done: "已完成",
	error: "执行出错",
};

const act = (kind: SessionActivityKind, label = LABELS[kind], updatedAt?: number): SessionLiveActivity =>
	updatedAt !== undefined ? { kind, label, updatedAt } : { kind, label };

function extractLeadingCommand(segment: string): string {
	let rest = segment.trimStart();
	let skipNext = false;
	for (let i = 0; i < 16 && rest.length > 0; i++) {
		const envMatch = !skipNext ? ENV_RE.exec(rest) : null;
		if (envMatch) {
			rest = rest.slice(envMatch[0].length).trimStart();
			continue;
		}
		const tokMatch = /^(?:"[^"]*"|'[^']*'|[^\s]+)/.exec(rest);
		if (!tokMatch) break;
		const token = tokMatch[0];
		rest = rest.slice(token.length).trimStart();
		if (skipNext) {
			skipNext = false;
			continue;
		}
		const base = (
			token
				.replaceAll(/^['"]+|['"]+$/g, "")
				.split(/[\\/]/)
				.pop() ?? ""
		)
			.replace(/\.(?:exe|cmd|bat|ps1)$/i, "")
			.toLowerCase();
		if (!base || WRAPPER_RE.test(base)) continue;
		if (token.startsWith("-")) {
			if (VALUE_FLAG_RE.test(token)) skipNext = true;
			continue;
		}
		if (i > 0 && /^\d+(?:\.\d+)?[smhd]?$/.test(token)) continue;
		return base;
	}
	return "";
}

function classifyShellCommand(args: unknown): SessionLiveActivity {
	const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : undefined;
	const raw = typeof rec?.command === "string" ? rec.command : typeof rec?.cmd === "string" ? rec.cmd : "";
	for (const seg of raw.slice(0, 1024).split(/&&|\|\||;|\r?\n/)) {
		const cmd = extractLeadingCommand(seg);
		if (!cmd || PREAMBLE_RE.test(cmd)) continue;
		if (PY_CMD_RE.test(cmd)) return act("python");
		if (R_CMD_RE.test(cmd)) return act("r_lang");
		if (HPC_CMD_RE.test(cmd)) return act("compute");
		if (R_EXT_RE.test(seg)) return act("r_lang");
		return act("terminal");
	}
	return act("terminal");
}

/** Pure, side-effect-free classifier mapping tool invocations to sanitized fixed activity labels. */
export function classifyToolActivity(toolName: string, args?: unknown): SessionLiveActivity {
	const name = toolName.trim().toLowerCase();
	if (!name) return act("terminal", "执行工具");
	if (SHELL_TOOLS.has(name)) return classifyShellCommand(args);
	if (name === "codemode") return act("python");
	for (const [pattern, kind] of DOMAIN_RULES) {
		if (pattern.test(name)) return act(kind);
	}
	return act("terminal", "执行工具");
}

interface SessionEntry {
	readonly activeTools: Map<string, SessionLiveActivity>;
	readonly pendingWaitIds: Set<string>;
	current: SessionLiveActivity;
}

/** Bounded in-memory tracker of live per-session semantic activities. */
export class SessionActivityTracker {
	private readonly entries = new Map<string, SessionEntry>();
	private readonly now: () => number;
	private seq = 0;

	constructor(options: { now?: () => number } = {}) {
		this.now = options.now ?? (() => Date.now());
	}

	private ensure(sessionId: string): SessionEntry {
		const existing = this.entries.get(sessionId);
		if (existing) return existing;
		if (this.entries.size >= MAX_TRACKED_SESSIONS) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) this.entries.delete(oldest);
		}
		const created: SessionEntry = {
			activeTools: new Map(),
			pendingWaitIds: new Set(),
			current: act("thinking", LABELS.thinking, this.now()),
		};
		this.entries.set(sessionId, created);
		return created;
	}

	private resumeState(entry: SessionEntry): SessionLiveActivity {
		const last = [...entry.activeTools.values()].pop();
		return last ? { ...last, updatedAt: this.now() } : act("thinking", LABELS.thinking, this.now());
	}

	onTurnStart(sessionId: string): SessionLiveActivity {
		const entry = this.ensure(sessionId);
		if (entry.pendingWaitIds.size === 0) entry.current = act("thinking", LABELS.thinking, this.now());
		return entry.current;
	}

	onThinking(sessionId: string): SessionLiveActivity {
		const entry = this.ensure(sessionId);
		if (entry.pendingWaitIds.size === 0 && entry.activeTools.size === 0)
			entry.current = act("thinking", LABELS.thinking, this.now());
		return entry.current;
	}

	onToolStart(sessionId: string, toolName: string, args?: unknown, toolCallId?: string): SessionLiveActivity {
		const entry = this.ensure(sessionId);
		const activity: SessionLiveActivity = { ...classifyToolActivity(toolName, args), updatedAt: this.now() };
		entry.activeTools.set(toolCallId ?? `tool_${++this.seq}`, activity);
		if (entry.pendingWaitIds.size === 0) entry.current = activity;
		return activity;
	}

	onToolEnd(sessionId: string, toolCallId?: string): SessionLiveActivity | undefined {
		const entry = this.entries.get(sessionId);
		if (!entry) return undefined;
		const target = toolCallId ?? [...entry.activeTools.keys()].pop();
		if (target !== undefined) entry.activeTools.delete(target);
		if (entry.pendingWaitIds.size === 0) entry.current = this.resumeState(entry);
		return entry.current;
	}

	onWaitingUser(sessionId: string, requestId: string): SessionLiveActivity {
		const entry = this.ensure(sessionId);
		entry.pendingWaitIds.add(requestId);
		entry.current = act("waiting_user", LABELS.waiting_user, this.now());
		return entry.current;
	}

	onWaitingUserResolved(sessionId: string, requestId: string): SessionLiveActivity | undefined {
		const entry = this.entries.get(sessionId);
		if (!entry) return undefined;
		entry.pendingWaitIds.delete(requestId);
		if (entry.pendingWaitIds.size === 0) entry.current = this.resumeState(entry);
		return entry.current;
	}

	onError(sessionId: string): SessionLiveActivity {
		const entry = this.ensure(sessionId);
		entry.current = act("error", LABELS.error, this.now());
		return entry.current;
	}

	onTurnEnd(sessionId: string): void {
		this.entries.delete(sessionId);
	}

	clearSession(sessionId: string): void {
		this.entries.delete(sessionId);
	}

	get(sessionId: string): SessionLiveActivity | undefined {
		return this.entries.get(sessionId)?.current;
	}
}

export function attachActivityToTrace(
	tracker: SessionActivityTracker,
	sessionId: string,
	event: SessionEvent,
	mapped: BridgeTraceEvent | null,
	isTerminal: boolean,
): BridgeTraceEvent | null {
	if (isTerminal || event.type === "agent_settled") {
		tracker.onTurnEnd(sessionId);
		return mapped;
	}
	let live: SessionLiveActivity | undefined;
	if (event.type === "agent_start" || event.type === "turn_start") live = tracker.onTurnStart(sessionId);
	else if (event.type === "message_update" && event.assistantMessageEvent.type.startsWith("thinking_"))
		live = tracker.onThinking(sessionId);
	else if (
		event.type === "message_end" &&
		event.message.role === "assistant" &&
		event.message.stopReason === "error"
	)
		live = tracker.onError(sessionId);
	else if (event.type === "tool_execution_start")
		live = tracker.onToolStart(sessionId, event.toolName, event.args, event.toolCallId);
	else if (event.type === "tool_execution_end") live = tracker.onToolEnd(sessionId, event.toolCallId);
	else if (event.type === "subagent_lifecycle") {
		const key = `subagent:${event.childSessionId}`;
		live =
			event.lifecycleState === "blocked"
				? tracker.onWaitingUser(sessionId, key)
				: (tracker.onWaitingUserResolved(sessionId, key) ?? tracker.get(sessionId));
	} else live = tracker.get(sessionId);
	return mapped?.type === "tool_stage" && live
		? { ...mapped, activityKind: live.kind, activityLabel: live.label }
		: mapped;
}
