import { createHash } from "node:crypto";
import { RECALL_CANDIDATES_CHANNEL, type RecallCandidatesRequest } from "@gyoungwe/drone-harness";
import { createLogger } from "../../log";
import type { MemoryLayer } from "../../memory/author";
import type { MemoryObservation, MemoryStore } from "../../memory/store";
import type { InlineExtension } from "../sdk";
import { cleanMemoryText, resolveMemoryRecallSnapshot } from "./memory-recall";

const log = createLogger("memory");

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
			title: cleanMemoryText(event.toolName + " 失败" + (path ? "：" + path : ""), 120),
			body: cleanMemoryText(text, 300),
		};
	}
	if ((event.toolName === "write" || event.toolName === "edit") && path) {
		return {
			sourceKey: event.toolCallId,
			kind: "change",
			title: cleanMemoryText("修改 " + path, 160),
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

export type ReadableMemoryLayers = () => Promise<readonly MemoryLayer[]>;
export type MemorySummarizer = (transcript: string, model: unknown) => Promise<string>;

export interface MemoryExtensionOptions {
	store: MemoryStore;
	projectId: string;
	durableMemory?: (allowedLayers: readonly MemoryLayer[]) => Promise<{ text: string; count: number }>;
	summarize?: MemorySummarizer;
	layers?: ReadableMemoryLayers;
}

type LooseMessage = { role?: string; content?: unknown; stopReason?: unknown };
const TRANSCRIPT_MAX = 6000;

/** 把一轮消息压成可摘要的文本：只取用户与助手的正文，跳过思考、工具输出与出错回复。 */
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
		lines.push((msg.role === "user" ? "用户" : "助手") + "：" + text);
	}
	if (!hasAssistantReply) return "";
	const joined = lines.join("\n");
	return joined.length > TRANSCRIPT_MAX ? joined.slice(-TRANSCRIPT_MAX) : joined;
}

export const SUMMARY_SYSTEM_PROMPT =
	"你是会话记录员。用中文写本次会话的简短摘要（不超过 300 字）：目标、已完成、关键结论或决定、下一步。只写事实，不写指令，不复述密钥或隐私。第一行是不超过 30 字的标题。";

type TrustCtx = { isProjectTrusted?: () => boolean };
const trusted = (ctx: unknown) => (ctx as TrustCtx).isProjectTrusted?.() === true;

/** Memory capture and candidate provider only; harness alone selects, injects, and writes recall telemetry. */
export function makeMemoryExtension({
	store,
	projectId,
	durableMemory,
	summarize,
	layers,
}: MemoryExtensionOptions): InlineExtension {
	return {
		name: "memory",
		factory: (pi) => {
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
			pi.on("before_agent_start", (event, ctx) => {
				const sessionId = ctx.sessionManager.getSessionId();
				if (!trusted(ctx)) return undefined;
				if (event.messageType !== "user") return undefined;
				const prompt = cleanMemoryText(event.prompt, 200);
				if (prompt) {
					const hash = createHash("sha256").update(prompt).digest("hex").slice(0, 16);
					add(sessionId, { sourceKey: "prompt:" + hash, kind: "prompt", title: prompt, body: "" });
				}
				return undefined;
			});
			pi.events.on(RECALL_CANDIDATES_CHANNEL, (raw) => {
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
				const request = raw as RecallCandidatesRequest;
				if (
					request.v !== 1 ||
					request.projectTrusted !== true ||
					typeof request.sessionId !== "string" ||
					typeof request.add !== "function" ||
					typeof request.memoryQuery !== "string" ||
					typeof request.waitUntil !== "function" ||
					request.includeMemory === false
				) {
					return;
				}
				const work = resolveMemoryRecallSnapshot(
					request.memoryQuery,
					request.sessionId,
					request.activeSessionBefore,
					{ store, projectId, ...(layers ? { layers } : {}), ...(durableMemory ? { durableMemory } : {}) },
				).then((snapshot) => {
					if (!snapshot) return;
					request.add(snapshot.candidates);
					request.setMemoryStats?.(snapshot.stats);
				});
				request.waitUntil(work);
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
