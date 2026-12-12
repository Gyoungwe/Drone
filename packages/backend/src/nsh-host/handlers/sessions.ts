import type { ContextUsageInfo, SessionMessage, SessionMeta } from "@drone/shared";
import { newPromptIds } from "@drone/shared";
import { mapAskRequest, mapPermissionRequest } from "../events-bridge";
import {
	type ChatMessage,
	type ContextUsageSnapshot,
	type InsectId,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type SessionDetail,
	type SessionSummary,
	type SubagentHandoffSnapshot,
} from "../types";
import { sessionModel } from "./bot-models";
import { modelCatalog } from "./models";

import { workspacePath } from "./workspace";

// UI2 composers send insect IDs. The Pi roster and /bot use role IDs.
const assistantIds = new Map([
	["bee", "main"],
	["dragonfly", "literature"],
	["beetle", "analysis"],
	["mantis", "review"],
	["ant", "knowledge"],
]);

function mapSessionMessage(message: SessionMessage, index: number): ChatMessage {
	const role = message.role === "user" || message.role === "assistant" ? message.role : "system";
	return {
		id: "entryId" in message && message.entryId ? message.entryId : `msg_${index}_${message.timestamp ?? 0}`,
		role,
		content: "text" in message ? message.text : "",
		createdAt: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
	};
}

function mapSessionMeta(
	meta: SessionMeta,
	runningIds: ReadonlySet<string>,
	archivedIds: ReadonlySet<string>,
): SessionSummary {
	const botId = meta.botId ?? "main";
	const updatedAt = meta.modifiedAt ?? meta.createdAt;
	return {
		id: meta.sessionId,
		title: meta.name || "Untitled session",
		cwd: meta.cwd,
		botId,
		updatedAt,
		messageCount: typeof meta.messageCount === "number" ? meta.messageCount : 0,
		running: runningIds.has(meta.sessionId),
		archived: archivedIds.has(meta.sessionId),
	};
}

function mapContextUsage(usage: ContextUsageInfo | null): ContextUsageSnapshot {
	const usedTokens = usage?.tokens ?? 0;
	const maxTokens = usage?.contextWindow ?? 0;
	const ratio =
		usage?.percent != null ? usage.percent / 100 : maxTokens > 0 ? Math.min(1, usedTokens / maxTokens) : 0;
	return { usedTokens, maxTokens, ratio };
}

function requireSessions(ctx: NshHostContext) {
	if (!ctx.backend.sessions) {
		throw new NshHostError("SERVICE_UNAVAILABLE", "Session service is not initialized");
	}
	return ctx.backend.sessions;
}

export function createSessionHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	// Pi does not publish an on-disk file until the first assistant turn.
	const fresh = new Map<string, SessionMeta>();
	async function listMetas() {
		const sessions = requireSessions(ctx);
		const persisted = await sessions.listAllSessions();
		const live = new Set(sessions.listActiveSessionRuntime().map((s) => s.sessionId));
		for (const m of persisted) fresh.delete(m.sessionId);
		for (const id of fresh.keys()) if (!live.has(id)) fresh.delete(id);
		return [...fresh.values(), ...persisted];
	}

	return {
		"sessions.list": async (): Promise<SessionSummary[]> => {
			const sessions = requireSessions(ctx);
			const metas = await listMetas();
			const active = sessions.listActiveSessionRuntime?.() ?? [];
			const runningIds = new Set(active.filter((r) => r.streaming).map((r) => r.sessionId));
			const archivedIds = new Set(await sessions.listArchivedSessionIds());
			return metas.map((m) => mapSessionMeta(m, runningIds, archivedIds));
		},

		"sessions.get": async (rawSessionId): Promise<SessionDetail> => {
			const sessionId = String(rawSessionId ?? "");
			const sessions = requireSessions(ctx);
			const metas = await listMetas();
			const found = metas.find((m) => m.sessionId === sessionId);
			if (!found) throw new NshHostError("NOT_FOUND", `Session not found: ${sessionId}`);
			const active = sessions.listActiveSessionRuntime?.() ?? [];
			const runningIds = new Set(active.filter((r) => r.streaming).map((r) => r.sessionId));
			const archivedIds = new Set(await sessions.listArchivedSessionIds());
			const rawMessages =
				(await sessions.peekSessionMessages?.(sessionId)) ?? (await sessions.getSessionMessages(sessionId));
			const ask = sessions.listPendingAsks().find((r) => r.sessionId === sessionId);
			const permission = ctx.backend.approvals?.listPending().find((r) => r.sessionId === sessionId);
			const usage = found.active ? await sessions.getContextUsage(sessionId) : null;
			return {
				meta: mapSessionMeta(found, runningIds, archivedIds),
				messages: rawMessages.map(mapSessionMessage),
				context: mapContextUsage(usage),
				pendingAsk: ask ? mapAskRequest(ask) : undefined,
				pendingPermission: permission ? mapPermissionRequest(permission) : undefined,
			};
		},

		"sessions.create": async (rawInput): Promise<SessionSummary> => {
			const input = (rawInput ?? {}) as { cwd?: string; title?: string; botId?: InsectId };
			const sessions = requireSessions(ctx);
			const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd : ctx.defaultCwd;
			const initialBotId = input.botId ? (assistantIds.get(input.botId) ?? input.botId) : undefined;
			const meta = await sessions.createSession({
				cwd: await workspacePath(ctx, cwd),
				initialBotId,
				...(await sessionModel(ctx, initialBotId ?? "main", await modelCatalog(ctx).listModels())),
			});
			if (input.title) {
				await sessions.setSessionName(meta.sessionId, input.title);
			}
			fresh.set(meta.sessionId, { ...meta, name: input.title ?? meta.name });
			const summary = mapSessionMeta(meta, new Set(), new Set());
			return {
				...summary,
				...(input.title ? { title: input.title } : {}),
				...(input.botId ? { botId: input.botId } : {}),
			};
		},

		...sessionActions(ctx, listMetas),
		...childActions(ctx),
	};
}
function sessionActions(
	ctx: NshHostContext,
	listMetas: () => Promise<SessionMeta[]>,
): Record<string, RpcHandler> {
	return {
		"sessions.send": async (rawSessionId, rawText) => {
			const sessionId = String(rawSessionId ?? "");
			const text = String(rawText ?? "");
			const sessions = requireSessions(ctx);
			if (!sessions.listActiveSessionRuntime().some((s) => s.sessionId === sessionId)) {
				const old = (await listMetas()).find((m) => m.sessionId === sessionId);
				if (!old?.sessionFile || old.readOnly) throw new NshHostError("NOT_FOUND", "No writable session");
				await workspacePath(ctx, old.cwd);
				await sessions.openSession(old.sessionFile);
			}
			const ids = newPromptIds();
			if (!ctx.messageIds?.has(sessionId)) ctx.messageIds?.set(sessionId, ids.assistantMessageId);
			const receipt = await sessions.prompt(sessionId, text, undefined, ids).catch((error) => {
				if (ctx.messageIds?.get(sessionId) === ids.assistantMessageId) ctx.messageIds.delete(sessionId);
				throw error;
			});
			const messageId = receipt.assistantMessageId ?? ids.assistantMessageId;
			return { messageId };
		},

		"sessions.abort": async (rawSessionId) => {
			await requireSessions(ctx).abort(String(rawSessionId ?? ""));
		},

		"sessions.respondAsk": async (rawRequestId, rawAnswers) => {
			const requestId = String(rawRequestId ?? "");
			const answers = (rawAnswers ?? {}) as Record<string, string | string[]>;
			const normalized: Record<string, { values?: string[]; customText?: string }> = Object.create(null);
			const ask = requireSessions(ctx)
				.listPendingAsks()
				.find((r) => r.id === requestId);
			for (const [k, v] of Object.entries(answers)) {
				const q = ask?.questions.find((item) => item.id === k);
				const values = Array.isArray(v) ? v : [v];
				normalized[k] =
					q?.type === "text"
						? { customText: values.join("\n") }
						: { values: values.map((value) => q?.options.find((o) => o.label === value)?.value ?? value) };
			}
			const ok = requireSessions(ctx).respondAsk(requestId, { answers: normalized, kind: "answer" });
			if (!ok) throw new NshHostError("NOT_FOUND", `Ask request not found: ${requestId}`);
		},

		"sessions.archive": async (rawSessionId) => {
			await requireSessions(ctx).archiveSession(String(rawSessionId ?? ""));
		},

		"sessions.contextUsage": async (rawSessionId): Promise<ContextUsageSnapshot> => {
			const raw = await requireSessions(ctx).getContextUsage(String(rawSessionId ?? ""));
			return mapContextUsage(raw);
		},
	};
}
function childActions(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"sessions.getChild": async (rawChildId): Promise<SubagentHandoffSnapshot | null> => {
			const childId = String(rawChildId ?? "");
			const sessions = requireSessions(ctx);
			const subs = await sessions.listSubagentSessions();
			const found = subs.find((s) => s.sessionId === childId);
			if (!found) return null;
			const rawMessages = found.sessionFile
				? await sessions.peekSubagentMessages(found.sessionFile)
				: await sessions.getSessionMessages(childId);
			const childMessages = rawMessages.map(mapSessionMessage);
			return {
				childSessionId: found.sessionId,
				botId: found.botId ?? "ant",
				title: found.name || childId,
				status: sessions.listActiveSessionRuntime().some((r) => r.sessionId === childId && r.streaming)
					? "running"
					: "completed",
				summary: childMessages.at(-1)?.content.slice(0, 240) ?? "",
				stepCount: childMessages.length,
				childMessages,
			};
		},

		"sessions.sendToChild": async (rawChildId, rawText) => {
			const childId = String(rawChildId ?? "");
			const text = String(rawText ?? "");
			await requireSessions(ctx).steerSubagent(childId, text, "steer");
			return { messageId: `child_${Date.now()}` };
		},
	};
}
