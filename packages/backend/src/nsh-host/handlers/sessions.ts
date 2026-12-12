import type { ContextUsageInfo, SessionMeta } from "@drone/shared";
import { newPromptIds } from "@drone/shared";
import { mapSessionMessages } from "../conversation-trace";
import { mapAskRequest, mapPermissionRequest } from "../events-bridge";
import {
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
import { conversationFiles, requireDirectory } from "./conversation-files";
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

function validateLevel(level: unknown): asserts level is string | undefined {
	if (
		level !== undefined &&
		(typeof level !== "string" ||
			!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level))
	)
		throw new NshHostError("INVALID_ARGS", "Invalid thinking level");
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
		thinkingLevel: meta.thinkingLevel ?? undefined,
		title: meta.name?.trim() && meta.name !== "Untitled session" ? meta.name : "新会话",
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
			const pendingAsks = sessions
				.listPendingAsks()
				.filter((r) => r.sessionId === sessionId)
				.map(mapAskRequest);
			const pendingPermissions = (ctx.backend.approvals?.listPending() ?? [])
				.filter((r) => r.sessionId === sessionId)
				.map(mapPermissionRequest);
			const usage = found.active ? await sessions.getContextUsage(sessionId) : null;
			return {
				meta: mapSessionMeta(found, runningIds, archivedIds),
				messages: mapSessionMessages(rawMessages),
				context: mapContextUsage(usage),
				pendingAsks,
				pendingPermissions,
				pendingAsk: pendingAsks[0],
				pendingPermission: pendingPermissions[0],
			};
		},

		"sessions.create": createSessionHandler(ctx, fresh),

		...sessionActions(ctx, listMetas),
		...childActions(ctx, listMetas),
	};
}
function createSessionHandler(ctx: NshHostContext, fresh: Map<string, SessionMeta>): RpcHandler {
	return async (rawInput): Promise<SessionSummary> => {
		const input = (rawInput ?? {}) as {
			cwd?: string;
			title?: string;
			botId?: InsectId;
			modelRef?: string;
			thinkingLevel?: string;
		};
		const { thinkingLevel } = input;
		validateLevel(thinkingLevel);
		const sessions = requireSessions(ctx);
		const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd : ctx.defaultCwd;
		const initialBotId = input.botId ? (assistantIds.get(input.botId) ?? input.botId) : undefined;
		const meta = await sessions.createSession({
			cwd: await workspacePath(ctx, cwd),
			initialBotId,
			thinkingLevel,
			...(await sessionModel(
				ctx,
				initialBotId ?? "main",
				await modelCatalog(ctx).listModels(),
				input.modelRef,
			)),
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
	};
}

function rethrowSessionError(error: unknown): never {
	if (error instanceof Error && /model|provider|api key|credential/i.test(error.message))
		throw new NshHostError("MODEL_UNAVAILABLE", "Model unavailable");
	throw error;
}
function sendSessionHandler(
	ctx: NshHostContext,
	listMetas: () => Promise<SessionMeta[]>,
	files: ReturnType<typeof conversationFiles>,
): RpcHandler {
	return async (rawSessionId, rawText, attachments, rawConfig) => {
		const config = (rawConfig ?? {}) as { modelRef?: string; thinkingLevel?: string };
		validateLevel(config.thinkingLevel);
		if (attachments !== undefined) await files.validate(attachments);
		const sessionId = String(rawSessionId ?? "");
		const text = String(rawText ?? "");
		const sessions = requireSessions(ctx);
		const old = (await listMetas()).find((m) => m.sessionId === sessionId);
		if (!old) throw new NshHostError("NOT_FOUND", "Session missing");
		const live = sessions.listActiveSessionRuntime().some((s) => s.sessionId === sessionId);
		if (old.readOnly || (!live && !old.sessionFile))
			throw new NshHostError("SESSION_READ_ONLY", "Read-only session");
		await requireDirectory(ctx, old.cwd);
		if (ctx.backend.models && ctx.backend.settings) {
			const models = (await modelCatalog(ctx).listModels()).filter((m) => m.enabled);
			const current = old.model;
			if (
				!models.length ||
				(!config.modelRef &&
					current &&
					!models.some((m) => m.provider === current.provider && m.id === current.modelId))
			)
				throw new NshHostError("MODEL_UNAVAILABLE", "Session model unavailable");
		}
		if (!live && old.sessionFile) await sessions.openSession(old.sessionFile).catch(rethrowSessionError);
		if (config.modelRef) {
			const model = await sessionModel(
				ctx,
				old.botId ?? "main",
				await modelCatalog(ctx).listModels(),
				config.modelRef,
			);
			if (!model.provider || !model.modelId) throw new NshHostError("MODEL_UNAVAILABLE", "Model unavailable");
			await sessions.setModel(sessionId, model.provider, model.modelId);
		}
		if (config.thinkingLevel) await sessions.setThinkingLevel(sessionId, config.thinkingLevel);
		const ids = newPromptIds();
		if (!ctx.messageIds?.has(sessionId)) ctx.messageIds?.set(sessionId, ids.assistantMessageId);
		const receipt = await sessions.prompt(sessionId, text, undefined, ids).catch((error) => {
			if (ctx.messageIds?.get(sessionId) === ids.assistantMessageId) ctx.messageIds.delete(sessionId);
			return rethrowSessionError(error);
		});
		const messageId = receipt.assistantMessageId ?? ids.assistantMessageId;
		return { messageId };
	};
}

function sessionActions(
	ctx: NshHostContext,
	listMetas: () => Promise<SessionMeta[]>,
): Record<string, RpcHandler> {
	const files = conversationFiles(ctx);
	return {
		"workspace.pickAttachment": files.pick,
		"workspace.validateAttachments": files.validate,
		"sessions.reselectWorkspace": async (id) => {
			const meta = (await listMetas()).find((m) => m.sessionId === id);
			if (!meta) throw new NshHostError("NOT_FOUND", "Session missing");
			return files.authorize(meta.cwd);
		},
		"sessions.send": sendSessionHandler(ctx, listMetas, files),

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
function getChildHandler(ctx: NshHostContext): RpcHandler {
	return async (rawChildId): Promise<SubagentHandoffSnapshot | null> => {
		const childId = String(rawChildId ?? "");
		const sessions = requireSessions(ctx);
		const subs = await sessions.listSubagentSessions();
		const found = subs.find((s) => s.sessionId === childId);
		if (!found) return null;
		const rawMessages = found.sessionFile
			? await sessions.peekSubagentMessages(found.sessionFile)
			: await sessions.getSessionMessages(childId);
		const childMessages = mapSessionMessages(rawMessages);
		return {
			childSessionId: found.sessionId,
			botId: found.botId ?? found.botName ?? "ant",
			readOnly: found.readOnly,
			title: found.name || "子助手",
			status: sessions.listActiveSessionRuntime().some((r) => r.sessionId === childId && r.streaming)
				? "running"
				: "completed",
			summary: childMessages.at(-1)?.content.slice(0, 240) ?? "",
			stepCount: childMessages.reduce((n, m) => n + (m.processSteps?.length || 1), 0),
			childMessages,
		};
	};
}

function childActions(
	ctx: NshHostContext,
	listMetas: () => Promise<SessionMeta[]>,
): Record<string, RpcHandler> {
	async function verifyChildTarget(parent: string, childId: string) {
		const sessions = requireSessions(ctx);
		const [subs, metas, archivedIds] = await Promise.all([
			sessions.listSubagentSessions(parent),
			listMetas(),
			sessions.listArchivedSessionIds?.() ?? [],
		]);
		const child = subs.find((item) => item.sessionId === childId && item.parentSessionId === parent);
		const owner = metas.find((meta) => meta.sessionId === parent);
		if (
			!parent ||
			!owner ||
			owner.readOnly ||
			owner.archived ||
			archivedIds.includes(parent) ||
			!child ||
			child.readOnly
		)
			throw new NshHostError("SESSION_READ_ONLY", "Read-only session");
		return { owner, child };
	}

	return {
		"sessions.getChild": getChildHandler(ctx),

		"sessions.sendToChild": async (rawChildId, rawText, rawParent) => {
			const childId = String(rawChildId ?? "");
			const text = String(rawText ?? "");
			const parent = String(rawParent ?? "");
			const sessions = requireSessions(ctx);
			const before = await verifyChildTarget(parent, childId);
			await requireDirectory(ctx, before.owner.cwd);
			await requireDirectory(ctx, before.child.cwd);
			const after = await verifyChildTarget(parent, childId);
			if (after.owner.cwd !== before.owner.cwd) await requireDirectory(ctx, after.owner.cwd);
			if (after.child.cwd !== before.child.cwd) await requireDirectory(ctx, after.child.cwd);
			const streaming = sessions
				.listActiveSessionRuntime()
				.some((item) => item.sessionId === childId && item.streaming);
			const receipt = await sessions.sendSubagentMessage(
				childId,
				parent,
				text,
				streaming ? "steer" : "followUp",
			);
			return { messageId: receipt.assistantMessageId };
		},
	};
}
