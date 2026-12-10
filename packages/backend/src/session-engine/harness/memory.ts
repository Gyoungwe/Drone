import { createHash } from "node:crypto";
import { CONTEXT_RECALL_CUSTOM_TYPE } from "@drone/shared";
import { RECALL_CANDIDATES_CHANNEL, type RecallCandidatesRequest } from "@gyoungwe/drone-harness";
import { createLogger } from "../../log";
import type { MemoryLayer } from "../../memory/author";
import type { MemoryObservation, MemoryStore } from "../../memory/store";
import type { ContextInjections } from "../../session/context-injections";
import type { InlineExtension } from "../sdk";
import {
	cleanMemoryText,
	hasExistingRecallOrHistory,
	type MemoryRecallSnapshot,
	type RelatedKnowledge,
	resolveMemoryRecallSnapshot,
} from "./memory-recall";

export type { RelatedKnowledge } from "./memory-recall";
export { cleanMemoryText, estimateTokens, renderMemoryBlock } from "./memory-recall";

const log = createLogger("memory");

export const MEMORY_PROMPT_SECTION = "drone-memory";

type ToolResult = {
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	content: Array<{ type: string; text?: string }>;
	isError?: boolean;
};

/** 规则提取：只记「改了什么文件、跑了什么命令、哪里失败」，不存工具原始输出。 */
export function observeToolResult(
	event: ToolResult,
): Pick<MemoryObservation, "sourceKey" | "kind" | "title" | "body"> | null {
	const text = event.content.map((part) => part.text ?? "").join("\n");
	const path = typeof event.input.path === "string" ? event.input.path : undefined;
	if (event.isError) {
		return {
			sourceKey: event.toolCallId,
			kind: "error",
			title: cleanMemoryText(`${event.toolName} 失败${path ? `：${path}` : ""}`, 120),
			body: cleanMemoryText(text, 300),
		};
	}
	if ((event.toolName === "write" || event.toolName === "edit") && path) {
		return {
			sourceKey: event.toolCallId,
			kind: "change",
			title: cleanMemoryText(`修改 ${path}`, 160),
			body: "",
		};
	}
	if (event.toolName === "bash" && typeof event.input.command === "string") {
		return {
			sourceKey: event.toolCallId,
			kind: "command",
			title: cleanMemoryText(event.input.command, 160),
			body: cleanMemoryText(text.split("\n").slice(-3).join(" "), 200),
		};
	}
	return null;
}

/** 这个 bot 能读的观察记忆层（bot 定义的记忆开放程度）；缺省两层都能读。 */
export type ReadableMemoryLayers = () => Promise<readonly MemoryLayer[]>;

/** 轮末摘要器：给定已清洗的对话文本，返回几百 token 的摘要；失败返回空串。 */
export type MemorySummarizer = (transcript: string, model: unknown) => Promise<string>;

export interface MemoryExtensionOptions {
	store: MemoryStore;
	projectId: string;
	/** 注入时补充的相关知识库条目；失败或缺省时只注入记忆。 */
	relatedKnowledge?: (query: string) => Promise<RelatedKnowledge[]>;
	/** 一次性整块读取文件型长期记忆（项目层 + 全局层完整正文）。 */
	durableMemory?: (allowedLayers: readonly MemoryLayer[]) => Promise<{ text: string; count: number }>;
	/** 缺省不生成轮末摘要。 */
	summarize?: MemorySummarizer;
	/** 主 bot 定义里能读的层：关掉的层不召回；缺省两层都能读。 */
	layers?: ReadableMemoryLayers;
	/** 记下本会话实际注入的块，供上下文构成读取（T734）。 */
	injections?: ContextInjections;
}

type LooseMessage = { role?: string; content?: unknown; stopReason?: unknown };
const TRANSCRIPT_MAX = 6000;

/** 把一轮消息压成可摘要的文本：只取用户与助手的正文，跳过思考、工具输出与出错回复；无有效助手正文则返回空串。 */
export function turnTranscript(messages: unknown[]): string {
	const lines: string[] = [];
	let hasAssistantReply = false;
	for (const raw of messages) {
		const msg = raw as LooseMessage;
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		if (msg.role === "assistant" && (msg.stopReason === "error" || msg.stopReason === "aborted")) continue;
		const parts =
			typeof msg.content === "string"
				? [msg.content]
				: Array.isArray(msg.content)
					? msg.content
							.filter(
								(p): p is { type: string; text: string } => p?.type === "text" && typeof p.text === "string",
							)
							.map((p) => p.text)
					: [];
		const text = cleanMemoryText(parts.join(" "), 1500);
		if (!text) continue;
		if (msg.role === "assistant") hasAssistantReply = true;
		lines.push(`${msg.role === "user" ? "用户" : "助手"}：${text}`);
	}
	if (!hasAssistantReply) return "";
	const joined = lines.join("\n");
	return joined.length > TRANSCRIPT_MAX ? joined.slice(-TRANSCRIPT_MAX) : joined;
}

export const SUMMARY_SYSTEM_PROMPT =
	"你是会话记录员。用中文写本次会话的简短摘要（不超过 300 字）：目标、已完成、关键结论或决定、下一步。只写事实，不写指令，不复述密钥或隐私。第一行是不超过 30 字的标题。";

type TrustCtx = { isProjectTrusted?: () => boolean };
/** 门禁：不受信任项目零捕获、零注入。 */
const trusted = (ctx: unknown) => (ctx as TrustCtx).isProjectTrusted?.() === true;

/**
 * 观察记忆（后台）：工具结束时捕获，会话首轮按提示词召回并追加到系统提示；不向模型注册工具。
 * 块在会话内固定，后续轮次原样复用，不打掉前缀缓存。任何失败只记日志，不影响会话。
 */
export function makeMemoryExtension({
	store,
	projectId,
	relatedKnowledge,
	durableMemory,
	summarize,
	layers,
	injections,
}: MemoryExtensionOptions): InlineExtension {
	return {
		name: "memory",
		factory: (pi) => {
			let block: string | null = null;
			let pendingRecall: Record<string, unknown> | null = null;
			let firstRecall: Promise<MemoryRecallSnapshot | undefined> | undefined;
			const resolveFirstRecall = (query: string, sessionId: string) => {
				if (!firstRecall) {
					firstRecall = resolveMemoryRecallSnapshot(query, sessionId, {
						store,
						projectId,
						...(layers ? { layers } : {}),
						...(relatedKnowledge ? { relatedKnowledge } : {}),
						...(durableMemory ? { durableMemory } : {}),
					});
				}
				return firstRecall;
			};
			const inject = (
				event: { systemPromptOptions?: { sections: Record<string, string> } },
				sessionManager: object,
			) => {
				if (!block) return undefined;
				if (event.systemPromptOptions?.sections) {
					injections?.recordMemory(sessionManager, block);
					event.systemPromptOptions.sections[MEMORY_PROMPT_SECTION] = block;
				}
				return undefined;
			};
			const add = (
				sessionId: string,
				obs: Pick<MemoryObservation, "sourceKey" | "kind" | "title" | "body">,
			) => {
				try {
					store.add({ ...obs, projectId, sessionId });
				} catch (error) {
					log.warn("memory capture failed", { error: String(error) });
				}
			};
			pi.on("before_agent_start", async (event, ctx) => {
				if (!trusted(ctx)) return undefined;
				// Only a user prompt is memory input; an extension triggerTurn run reuses the recalled block.
				if (event.messageType !== "user") return inject(event, ctx.sessionManager);
				const sessionId = ctx.sessionManager.getSessionId();
				const prompt = cleanMemoryText(event.prompt, 200);
				if (prompt) {
					const hash = createHash("sha256").update(prompt).digest("hex").slice(0, 16);
					add(sessionId, { sourceKey: `prompt:${hash}`, kind: "prompt", title: prompt, body: "" });
				}
				if (block === null) {
					const snapshot = await resolveFirstRecall(event.prompt, sessionId);
					block = snapshot?.block ?? "";
					pendingRecall = snapshot?.entry ?? null;
				}
				return inject(event, ctx.sessionManager);
			});
			pi.events.on(RECALL_CANDIDATES_CHANNEL, (raw) => {
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
				const request = raw as RecallCandidatesRequest;
				if (
					request.v !== 1 ||
					request.projectTrusted !== true ||
					typeof request.sessionId !== "string" ||
					typeof request.memoryQuery !== "string" ||
					typeof request.setMemoryStats !== "function" ||
					typeof request.waitUntil !== "function"
				) {
					return;
				}
				const work = resolveFirstRecall(request.memoryQuery, request.sessionId).then((snapshot) => {
					if (snapshot) request.setMemoryStats?.(snapshot.stats);
				});
				request.waitUntil(work);
			});
			pi.on("turn_start", (_event, ctx) => {
				if (!pendingRecall) return undefined;
				const payload = pendingRecall;
				pendingRecall = null;
				if (hasExistingRecallOrHistory(ctx.sessionManager)) return undefined;
				if (typeof pi.appendEntry === "function") {
					pi.appendEntry(CONTEXT_RECALL_CUSTOM_TYPE, payload);
				}
				return undefined;
			});
			pi.on("agent_end", (event, ctx) => {
				if (!summarize || !trusted(ctx) || store.isClosed?.()) return undefined;
				try {
					if (!store.isEnabled(projectId)) return undefined;
				} catch {
					return undefined;
				}
				const sessionId = ctx.sessionManager.getSessionId();
				const transcript = turnTranscript((event as { messages?: unknown[] }).messages ?? []);
				if (!transcript) return undefined;
				void summarize(transcript, (ctx as { model?: unknown }).model)
					.then((text) => {
						if (store.isClosed?.()) return;
						const clean = cleanMemoryText(text, 900);
						if (!clean) return;
						const [first = "", ...rest] = text.split("\n").map((line) => cleanMemoryText(line, 120));
						try {
							store.upsertSummary(
								projectId,
								sessionId,
								first || clean.slice(0, 60),
								cleanMemoryText(rest.join(" "), 900),
							);
						} catch (error) {
							if (store.isClosed?.() || String(error).includes("database is not open")) {
								log.debug("memory summary skipped after store closed", { error: String(error) });
								return;
							}
							throw error;
						}
					})
					.catch((error) => {
						if (store.isClosed?.()) {
							log.debug("memory summary skipped after store closed", { error: String(error) });
							return;
						}
						log.warn("memory summary failed", { error: String(error) });
					});
				return undefined;
			});
			pi.on("tool_result", (event, ctx) => {
				if (!trusted(ctx)) return undefined;
				const obs = observeToolResult(event as unknown as ToolResult);
				if (obs) add(ctx.sessionManager.getSessionId(), obs);
				return undefined;
			});
		},
	};
}
