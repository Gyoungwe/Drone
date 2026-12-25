import type { RouteHint } from "@drone/shared";
import { sanitizeErrorMessage } from "./hardening";
import { formatDeliverFilesSummary } from "./turn-deliverables";
import { formatShowImageSummary } from "./turn-inline-images";
import type { ProcessTraceStep } from "./types";

const MAX_INLINE_LENGTH = 220;
const MAX_THINKING_LENGTH = 1500;
const MAX_THINKING_BUFFER = 2000;
const MAX_PATH_LENGTH = 80;
const ROUTE_DOMAIN_LABELS: Record<string, string> = {
	"literature-web": "文献检索",
	"writing-review": "写作审稿",
	"stats-ml": "统计与机器学习",
	"knowledge-base": "知识库",
	"data-compute": "数据计算",
	"single-cell-omics": "单细胞组学",
	genomics: "基因组学",
	"bio-databases": "生物数据库",
	"research-planning": "研究规划",
	"figures-presentation": "图表展示",
	proteomics: "蛋白质组",
	"structural-bio": "结构生物学",
	"drug-discovery": "药物研发",
	"clinical-epidemiology": "临床流病",
	"lab-protocols": "实验方案",
};
const GENERIC_ARG_KEYS = [
	"query",
	"url",
	"doi",
	"path",
	"file_path",
	"action",
	"title",
	"command",
	"name",
	"pattern",
	"task",
] as const;

function truncateText(text: string, maxLen: number): string {
	return text.length > maxLen ? `${text.slice(0, maxLen - 1).trimEnd()}…` : text;
}

function cleanInline(raw: string, maxLen = MAX_INLINE_LENGTH): string | undefined {
	const text = sanitizeErrorMessage(raw)
		.replaceAll(/[\r\n\0]+/g, " ")
		.replaceAll(/\s{2,}/g, " ")
		.trim();
	return text ? truncateText(text, maxLen) : undefined;
}

function shortenPath(raw: string): string | undefined {
	const cleaned = cleanInline(raw, MAX_INLINE_LENGTH);
	if (!cleaned) return undefined;
	const isAbsolute = cleaned.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cleaned);
	const sep = cleaned.includes("\\") && !cleaned.includes("/") ? "\\" : "/";
	const parts = cleaned.split(/[\\/]+/).filter(Boolean);
	if ((isAbsolute && parts.length > 3) || cleaned.length > MAX_PATH_LENGTH) {
		const tail3 = parts.slice(-3).join(sep);
		if (tail3.length <= MAX_PATH_LENGTH) return `…${sep}${tail3}`;
		const tail2 = parts.slice(-2).join(sep);
		return truncateText(`…${sep}${tail2}`, MAX_INLINE_LENGTH);
	}
	return cleaned;
}

function parseRecord(args: unknown): { record?: Record<string, unknown>; rawString?: string } {
	if (args === null || args === undefined) return {};
	if (typeof args === "string") {
		const trimmed = args.trim();
		if (!trimmed) return {};
		if (trimmed.startsWith("{")) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					return { record: parsed as Record<string, unknown> };
				}
			} catch {
				// Fall through to treat as plain string.
			}
		}
		return { rawString: trimmed };
	}
	if (typeof args === "object" && !Array.isArray(args)) {
		return { record: args as Record<string, unknown> };
	}
	return {};
}

function pickString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function pickNumber(record: Record<string, unknown>, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isCommentLine(line: string): boolean {
	return /^(?:\/\/|#|\/\*|\*\/|\*(?:\s|$)|--)/.test(line);
}

function formatCodemode(code: string): string | undefined {
	const lines = code
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;
	const firstEffective = lines.find((line) => !isCommentLine(line)) ?? lines[0];
	if (!firstEffective) return undefined;
	const extra = Math.max(0, lines.length - 1);
	const suffix = extra > 0 ? ` … (+${extra} 行)` : "";
	const head = cleanInline(firstEffective, Math.max(20, MAX_INLINE_LENGTH - suffix.length));
	return head ? `${head}${suffix}` : undefined;
}

function formatFileAccess(record: Record<string, unknown>): string | undefined {
	const rawPath = pickString(record, "path", "file_path");
	if (!rawPath) return undefined;
	const shortPath = shortenPath(rawPath);
	if (!shortPath) return undefined;
	const offset = pickNumber(record, "offset");
	const limit = pickNumber(record, "limit");
	if (offset !== undefined && limit !== undefined) {
		return truncateText(`${shortPath} (L${offset}–${offset + Math.max(0, limit - 1)})`, MAX_INLINE_LENGTH);
	}
	if (offset !== undefined) return truncateText(`${shortPath} (L${offset}+)`, MAX_INLINE_LENGTH);
	if (limit !== undefined) return truncateText(`${shortPath} (${limit} 行)`, MAX_INLINE_LENGTH);
	return shortPath;
}

function formatSearch(record: Record<string, unknown>): string | undefined {
	const pattern = pickString(record, "pattern", "query");
	const rawPath = pickString(record, "path", "dir");
	const cleanPattern = pattern ? cleanInline(pattern, 120) : undefined;
	const shortPath = rawPath ? shortenPath(rawPath) : undefined;
	if (cleanPattern && shortPath) return truncateText(`${cleanPattern} · ${shortPath}`, MAX_INLINE_LENGTH);
	return cleanPattern ?? shortPath;
}

function formatCapabilityLookup(record: Record<string, unknown>): string | undefined {
	const direct = pickString(record, "query", "name");
	if (direct) return cleanInline(direct);
	const names = record.names;
	if (Array.isArray(names)) {
		const list = names.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
		if (list.length > 0) return cleanInline(list.join(", "));
	}
	return undefined;
}

function formatSubagent(record: Record<string, unknown>): string | undefined {
	const bot = pickString(record, "bot", "agent", "botName");
	const task = pickString(record, "task", "prompt");
	const cleanBot = bot ? cleanInline(bot, 48) : undefined;
	const cleanTask = task ? cleanInline(task, 160) : undefined;
	if (cleanBot && cleanTask) return truncateText(`@${cleanBot}: ${cleanTask}`, MAX_INLINE_LENGTH);
	return cleanTask ?? (cleanBot ? `@${cleanBot}` : undefined);
}

function formatResearchPlan(record: Record<string, unknown>): string | undefined {
	const a = pickString(record, "action");
	const p = pickString(record, "planId", "plan_id");
	const action = a && /^[\p{L}\p{N}_-]{1,48}$/u.test(a) && cleanInline(a, 48) === a ? a : undefined;
	const planId = p && /^[\p{L}\p{N}_.:-]{1,80}$/u.test(p) && cleanInline(p, 80) === p ? p : undefined;
	return action && planId ? `${action} · planId=${planId}` : planId ? `planId=${planId}` : action;
}

function formatGenericRecord(record: Record<string, unknown>): string | undefined {
	for (const key of GENERIC_ARG_KEYS) {
		const value = pickString(record, key);
		if (!value) continue;
		return key === "path" || key === "file_path" ? shortenPath(value) : cleanInline(value);
	}
	return undefined;
}

export function formatToolArgsSummary(toolName: string, args: unknown): string | undefined {
	const { record, rawString } = parseRecord(args);
	const name = toolName.toLowerCase();

	if (record) {
		if (name === "bash" || name === "exec") {
			const cmd = pickString(record, "command", "cmd");
			return cmd ? cleanInline(`$ ${cmd}`) : undefined;
		}
		if (name === "codemode") {
			const code = pickString(record, "code");
			return code ? formatCodemode(code) : undefined;
		}
		if (name === "read" || name === "write" || name === "edit") {
			return formatFileAccess(record);
		}
		if (name === "find" || name === "grep" || name === "ls") {
			return formatSearch(record);
		}
		if (name === "tool_search" || name === "capability_load") {
			return formatCapabilityLookup(record);
		}
		if (name === "subagent" || /subagent|delegate/.test(name)) {
			return formatSubagent(record);
		}
		if (name === "research_plan") return formatResearchPlan(record);
		if (name === "deliver_files") return formatDeliverFilesSummary(record, cleanInline);
		if (name === "show_image") return formatShowImageSummary(record, cleanInline);
		return formatGenericRecord(record);
	}

	if (rawString) {
		if (name === "research_plan") return undefined;
		if (name === "bash" || name === "exec") return cleanInline(`$ ${rawString}`);
		if (name === "read" || name === "write" || name === "edit") return shortenPath(rawString);
		return cleanInline(rawString);
	}
	return undefined;
}

export function formatThinkingDetail(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const bounded = trimmed.length > 2000 ? trimmed.slice(0, 2000) : trimmed;
	const sanitized = sanitizeErrorMessage(bounded)
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		.replaceAll("\0", "")
		.trim();
	if (!sanitized) return undefined;
	return sanitized.length > MAX_THINKING_LENGTH
		? `${sanitized.slice(0, MAX_THINKING_LENGTH - 1).trimEnd()}…`
		: sanitized;
}

export function readReasoningTokens(message: unknown): number {
	if (!message || typeof message !== "object" || !("usage" in message)) return 0;
	const usage = (message as { usage?: unknown }).usage;
	if (!usage || typeof usage !== "object" || !("reasoning" in usage)) return 0;
	const reasoning = (usage as { reasoning?: unknown }).reasoning;
	return typeof reasoning === "number" && Number.isFinite(reasoning) && reasoning > 0 ? reasoning : 0;
}

export function messageHasThinkingBlock(message: unknown): boolean {
	if (!message || typeof message !== "object" || !("content" in message)) return false;
	const content = (message as { content?: unknown }).content;
	return (
		Array.isArray(content) &&
		content.some((block) =>
			Boolean(block && typeof block === "object" && (block as { type?: unknown }).type === "thinking"),
		)
	);
}

export function formatReasoningFallbackDetail(reasoning: number): string {
	return `模型已完成深度思考（${reasoning} tokens；本步未输出思考摘要）`;
}

function routeEngineLabel(route: RouteHint): string {
	if (route.engine === "laya-local") return "Laya 本地路由";
	if (route.engine === "hosted-jev") return "云端 Jev 路由";
	if (route.source === "named") return "显式指定技能";
	if (route.source === "rule") return "规则快速路由";
	return "Jev 智能路由";
}

export function formatRouteDetail(route: RouteHint): string {
	const domains =
		route.domains.length > 0
			? route.domains.map((domain) => ROUTE_DOMAIN_LABELS[domain] ?? domain).join("、")
			: "通用科研";
	const hasConfidence =
		typeof route.confidence === "number" &&
		Number.isFinite(route.confidence) &&
		route.confidence >= 0 &&
		route.confidence <= 1;
	const confidence = hasConfidence ? `（置信度 ${Math.round(route.confidence * 100)}%）` : "";
	const named = route.named?.length ? ` · 点名：${route.named.join("、")}` : "";
	return `${routeEngineLabel(route)} · 命中：${domains}${confidence}${named}`;
}

export interface ActiveThinkingStep {
	readonly key: string;
	readonly id: string;
	readonly sessionId: string;
	readonly startedAt: number;
	buffer: string;
}

export interface ThinkingTraceState {
	readonly active: Map<string, ActiveThinkingStep>;
	readonly hasBlock: Set<string>;
}

export function createThinkingTraceState(): ThinkingTraceState {
	return { active: new Map(), hasBlock: new Set() };
}

export function clearThinkingTraceState(state: ThinkingTraceState, sessionId: string): void {
	state.hasBlock.delete(sessionId);
	for (const [key, entry] of state.active) {
		if (entry.sessionId === sessionId) state.active.delete(key);
	}
}

function resolveThinkingKey(
	state: ThinkingTraceState,
	sessionId: string,
	delta: { type: "thinking_start" | "thinking_delta" | "thinking_end"; contentIndex?: number },
): string {
	if (typeof delta.contentIndex === "number" && Number.isFinite(delta.contentIndex)) {
		return `${sessionId}:${delta.contentIndex}`;
	}
	const fallbackKey = `${sessionId}:0`;
	if (delta.type === "thinking_start" || state.active.has(fallbackKey)) return fallbackKey;
	let latestKey: string | undefined;
	for (const [key, entry] of state.active) {
		if (entry.sessionId === sessionId) latestKey = key;
	}
	return latestKey ?? fallbackKey;
}

export function updateThinkingStep(
	state: ThinkingTraceState,
	sessionId: string,
	stepId: string,
	delta: {
		type: "thinking_start" | "thinking_delta" | "thinking_end";
		contentIndex?: number;
		delta?: string;
		content?: string;
	},
	now = Date.now(),
): ProcessTraceStep {
	const key = resolveThinkingKey(state, sessionId, delta);
	state.hasBlock.add(sessionId);
	if (delta.type === "thinking_start") {
		state.active.set(key, { key, id: stepId, sessionId, startedAt: now, buffer: "" });
		return { id: stepId, kind: "thinking", label: "思考中", status: "running" };
	}
	if (delta.type === "thinking_delta") {
		let entry = state.active.get(key);
		if (!entry) {
			entry = { key, id: stepId, sessionId, startedAt: now, buffer: "" };
			state.active.set(key, entry);
		}
		if (entry.buffer.length < MAX_THINKING_BUFFER && delta.delta) {
			entry.buffer = (entry.buffer + delta.delta).slice(0, MAX_THINKING_BUFFER);
		}
		const detail = formatThinkingDetail(entry.buffer);
		return {
			id: entry.id,
			kind: "thinking",
			label: "思考中",
			status: "running",
			...(detail ? { detail } : {}),
		};
	}
	const entry = state.active.get(key);
	state.active.delete(key);
	const durationMs = entry ? Math.max(0, now - entry.startedAt) : undefined;
	const finalText =
		typeof delta.content === "string" && delta.content ? delta.content : (entry?.buffer ?? "");
	const detail = formatThinkingDetail(finalText);
	return {
		id: entry?.id ?? stepId,
		kind: "thinking",
		label: "思考过程",
		status: "done",
		...(durationMs !== undefined ? { durationMs } : {}),
		...(detail ? { detail } : {}),
	};
}

export function finalizeDanglingThinking(
	state: ThinkingTraceState,
	sessionId: string,
	now = Date.now(),
): ProcessTraceStep[] {
	const finalized: ProcessTraceStep[] = [];
	for (const [key, entry] of state.active) {
		if (entry.sessionId !== sessionId) continue;
		state.active.delete(key);
		const durationMs = Math.max(0, now - entry.startedAt);
		const detail = formatThinkingDetail(entry.buffer);
		finalized.push({
			id: entry.id,
			kind: "thinking",
			label: "思考过程",
			status: "done",
			durationMs,
			...(detail ? { detail } : {}),
		});
	}
	return finalized;
}
