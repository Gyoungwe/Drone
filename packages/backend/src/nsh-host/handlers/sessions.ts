import type { SessionMeta } from "@drone/shared";
import { newPromptIds } from "@drone/shared";
import { filterByProjectDir } from "../../project/project-path";
import { mapSessionMessages } from "../conversation-trace";
import { mapAskRequest, mapPermissionRequest } from "../events-bridge";
import { preloadReceiptScope } from "../receipt-replay";
import { runningClockMap, streamClock } from "../run-clock";
import { preferences } from "../state";
import { buildChildSessionSnapshot } from "../subagent-snapshot";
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
import { assertVisionSupported, sessionModel } from "./bot-models";
import {
	buildPersistedHistoryContextUsage,
	readLiveContextUsage,
	resolveSessionContextUsage,
} from "./context-usage-map";
import { conversationFiles, formatPromptWithAttachments, pick, requireDirectory } from "./conversation-files";
import { modelCatalog } from "./models";
import { prepareSessionCommentRefs } from "./session-comments";
import { resolvePersistedSessionContextWindow } from "./session-context-window";
import { loadedResourcesHandler } from "./session-loaded-resources";
import {
	parseSessionsListFilter,
	sessionManageHandlers,
	validateThinkingLevel as validateLevel,
} from "./session-manage";
import { finishLocalSlashCommand, slashCommandHandlers } from "./slash-commands";
import { resolveSwarmSlash } from "./swarm-slash-fallback";
import { workspacePath } from "./workspace";

// UI2 composers send insect IDs. The Pi roster and /bot use role IDs.
const assistantIds = new Map([
	["bee", "main"],
	["dragonfly", "literature"],
	["beetle", "analysis"],
	["mantis", "review"],
	["ant", "knowledge"],
]);

function mapSessionMeta(
	meta: SessionMeta,
	runningIds: ReadonlyMap<string, { activeRunId?: string; runStartedAt?: number }>,
	archivedIds: ReadonlySet<string>,
	liveActivity?: SessionSummary["liveActivity"],
): SessionSummary {
	const running = runningIds.has(meta.sessionId);
	const visible =
		liveActivity && (running || liveActivity.kind === "waiting_user") ? liveActivity : undefined;
	return {
		id: meta.sessionId,
		thinkingLevel: meta.thinkingLevel ?? undefined,
		title: meta.name?.trim() && meta.name !== "Untitled session" ? meta.name : "新会话",
		cwd: meta.cwd,
		botId: meta.botId ?? "main",
		updatedAt: meta.modifiedAt ?? meta.createdAt,
		messageCount: typeof meta.messageCount === "number" ? meta.messageCount : 0,
		running,
		...streamClock(runningIds.get(meta.sessionId) ?? {}),
		archived: archivedIds.has(meta.sessionId),
		...(visible ? { liveActivity: visible } : {}),
	};
}
function requireSessions(ctx: NshHostContext) {
	if (!ctx.backend.sessions)
		throw new NshHostError("SERVICE_UNAVAILABLE", "Session service is not initialized");
	return ctx.backend.sessions;
}

function sessionSnapshot(ctx: NshHostContext, fresh: Map<string, SessionMeta>) {
	return async () => {
		const sessions = requireSessions(ctx);
		const persisted = await sessions.listAllSessions();
		const active = sessions.listActiveSessionRuntime();
		const live = new Set(active.map((runtime) => runtime.sessionId));
		for (const meta of persisted) fresh.delete(meta.sessionId);
		for (const id of fresh.keys()) if (!live.has(id)) fresh.delete(id);
		const metas = [...fresh.values(), ...persisted];
		function find(id: unknown) {
			const found = metas.find((meta) => meta.sessionId === id);
			if (!found) throw new NshHostError("NOT_FOUND", "Session missing");
			return found;
		}
		async function mapper() {
			const running = runningClockMap(active);
			const archived = new Set(await sessions.listArchivedSessionIds());
			return (meta: SessionMeta) =>
				mapSessionMeta(meta, running, archived, ctx.activityTracker?.get(meta.sessionId));
		}
		return { sessions, metas, live, find, mapper };
	};
}
export function createSessionHandlers(ctx: NshHostContext, choose = pick): Record<string, RpcHandler> {
	const fresh = new Map<string, SessionMeta>();
	const snapshot = sessionSnapshot(ctx, fresh);
	return {
		"sessions.list": async (rawFilter): Promise<SessionSummary[]> => {
			const filter = parseSessionsListFilter(rawFilter);
			const { metas, mapper } = await snapshot();
			const scopedMetas =
				filter?.cwd !== undefined ? await filterByProjectDir(metas, filter.cwd, (m) => m.cwd) : metas;
			const rows = scopedMetas.map(await mapper());
			return filter?.includeArchived === false ? rows.filter((row) => !row.archived) : rows;
		},
		"sessions.get": async (rawSessionId): Promise<SessionDetail> => {
			const sessionId = String(rawSessionId ?? "");
			const sessions = requireSessions(ctx);
			const active = sessions.listActiveSessionRuntime();
			const live = new Set(active.map((runtime) => runtime.sessionId));
			const found = sessions.findSessionMeta
				? await sessions.findSessionMeta(sessionId).then((persisted) => {
						if (persisted) fresh.delete(sessionId);
						return persisted ?? (live.has(sessionId) ? fresh.get(sessionId) : undefined);
					})
				: (await snapshot()).find(sessionId);
			if (!found) throw new NshHostError("NOT_FOUND", "Session missing");
			const running = runningClockMap(active);
			const [archivedIds, peeked, todos] = await Promise.all([
				sessions.listArchivedSessionIds(),
				sessions.peekSessionMessages?.(sessionId, found) ?? sessions.getSessionMessages(sessionId),
				Promise.resolve()
					.then(() => sessions.getTodos?.(sessionId) ?? [])
					.catch(() => []),
			]);
			const rawMessages = peeked ?? (await sessions.getSessionMessages(sessionId));
			const pendingAsks = sessions
				.listPendingAsks()
				.filter((r) => r.sessionId === sessionId)
				.map(mapAskRequest);
			const pendingPermissions = (ctx.backend.approvals?.listPending() ?? [])
				.filter((r) => r.sessionId === sessionId)
				.map(mapPermissionRequest);
			const resolveMax = () => resolvePersistedSessionContextWindow(ctx, sessionId, found);
			const context = found.active
				? await readLiveContextUsage(sessions, sessionId, resolveMax)
				: buildPersistedHistoryContextUsage(rawMessages, await resolveMax());
			const scope = await preloadReceiptScope(ctx.agentDir, rawMessages, found, ctx.extensionRoots);
			return {
				meta: mapSessionMeta(found, running, new Set(archivedIds), ctx.activityTracker?.get(found.sessionId)),
				messages: mapSessionMessages(rawMessages, ctx.agentDir, scope),
				context,
				todos,
				pendingAsks,
				pendingPermissions,
				pendingAsk: pendingAsks[0],
				pendingPermission: pendingPermissions[0],
			};
		},
		"sessions.create": createSessionHandler(ctx, fresh),
		...sessionActions(ctx, snapshot, choose),
		...sessionManageHandlers(ctx, snapshot, fresh),
		...slashCommandHandlers(ctx),
		...childActions(ctx, async () => (await snapshot()).metas),
	};
}
async function syncSessionPermissionMode(ctx: NshHostContext, sessionId: string): Promise<void> {
	if (!ctx.backend.sessionPermissions) return;
	const prefs = await preferences(ctx)
		.read()
		.catch(() => null);
	if (prefs?.permissionMode !== "full") return;
	try {
		ctx.backend.sessionPermissions.setMode(sessionId, "fullAccess");
	} catch {
		// Ignore if session is not bound to SessionPermissionService yet.
	}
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
		const [safeCwd, allModels] = await Promise.all([workspacePath(ctx, cwd), modelCatalog(ctx).listModels()]);
		const resolvedModel = await sessionModel(ctx, initialBotId ?? "main", allModels, input.modelRef);
		const meta = await sessions.createSession({
			cwd: safeCwd,
			initialBotId,
			thinkingLevel,
			...resolvedModel,
		});
		await Promise.all([
			input.title ? sessions.setSessionName(meta.sessionId, input.title) : Promise.resolve(),
			syncSessionPermissionMode(ctx, meta.sessionId),
		]);
		ctx.telemetry?.recordSessionMeta(meta.sessionId, input.title ?? meta.name);
		fresh.set(meta.sessionId, { ...meta, name: input.title ?? meta.name });
		const summary = mapSessionMeta(meta, new Map(), new Set());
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
	snapshot: ReturnType<typeof sessionSnapshot>,
	files: ReturnType<typeof conversationFiles>,
): RpcHandler {
	return async (rawSessionId, rawText, attachments, rawConfig) => {
		const config = (rawConfig ?? {}) as { modelRef?: string; thinkingLevel?: string; commentRefs?: unknown };
		validateLevel(config.thinkingLevel);
		const comments = prepareSessionCommentRefs(config.commentRefs);
		const { images, nonImagePaths } = attachments
			? await files.load(attachments)
			: { images: [], nonImagePaths: [] };
		const sessionId = String(rawSessionId ?? "");
		const text = formatPromptWithAttachments(String(rawText ?? ""), images.length, nonImagePaths);
		const view = await snapshot();
		const sessions = view.sessions;
		const old = view.find(sessionId);
		const live = view.live.has(sessionId);
		if (old.readOnly || (!live && !old.sessionFile))
			throw new NshHostError("SESSION_READ_ONLY", "Read-only session");
		await requireDirectory(ctx, old.cwd);
		let allModels: Awaited<ReturnType<ReturnType<typeof modelCatalog>["listModels"]>> | undefined;
		if (ctx.backend.models && ctx.backend.settings) {
			allModels = await modelCatalog(ctx).listModels();
			const models = allModels.filter((m) => m.enabled);
			const current = old.model;
			if (
				!models.length ||
				(!config.modelRef &&
					current &&
					!models.some((m) => m.provider === current.provider && m.id === current.modelId))
			)
				throw new NshHostError("MODEL_UNAVAILABLE", "Session model unavailable");
			if (images.length > 0) {
				await assertVisionSupported(ctx, allModels, old.botId ?? "main", current, config.modelRef);
			}
		}
		if (!live && old.sessionFile) {
			await sessions.openSession(old.sessionFile).catch(rethrowSessionError);
			await syncSessionPermissionMode(ctx, sessionId);
		}
		if (config.modelRef) {
			const model = await sessionModel(
				ctx,
				old.botId ?? "main",
				allModels ?? (await modelCatalog(ctx).listModels()),
				config.modelRef,
			);
			if (!model.provider || !model.modelId) throw new NshHostError("MODEL_UNAVAILABLE", "Model unavailable");
			await sessions.setModel(sessionId, model.provider, model.modelId).catch(rethrowSessionError);
		}
		if (config.thinkingLevel) await sessions.setThinkingLevel(sessionId, config.thinkingLevel);
		const ids = newPromptIds();
		const swarm = await resolveSwarmSlash(ctx, sessions, old, text, ids.assistantMessageId);
		if (swarm.handled) return { messageId: swarm.messageId };
		ctx.telemetry?.recordSessionMeta(sessionId, old.name);
		if (!ctx.messageIds?.has(sessionId)) ctx.messageIds?.set(sessionId, ids.assistantMessageId);
		const v = { allModels, botId: old.botId ?? "main", current: old.model, modelRef: config.modelRef };
		const resolved = await comments.resolveForPrompt(ctx, old.cwd, images, v);
		const receipt = await sessions
			.prompt(sessionId, comments.apply(swarm.text, resolved.visual), resolved.images, ids)
			.catch((error) => {
				if (ctx.messageIds?.get(sessionId) === ids.assistantMessageId) ctx.messageIds.delete(sessionId);
				return rethrowSessionError(error);
			});
		const messageId = receipt.assistantMessageId ?? ids.assistantMessageId;
		await comments.record(ctx, sessions, sessionId, old.cwd, messageId, ids.clientMessageId);
		if (receipt.kind === "command") finishLocalSlashCommand(ctx, sessionId, text, messageId);
		return { messageId };
	};
}

function sessionActions(
	ctx: NshHostContext,
	snapshot: ReturnType<typeof sessionSnapshot>,
	choose = pick,
): Record<string, RpcHandler> {
	const files = conversationFiles(ctx, choose);
	return {
		"workspace.pickAttachment": (rawPath) => files.pick(rawPath),
		"workspace.validateAttachments": files.validate,
		"sessions.reselectWorkspace": async (id) => {
			const meta = (await snapshot()).find(id);
			return files.authorize(meta.cwd);
		},
		"sessions.send": sendSessionHandler(ctx, snapshot, files),
		"sessions.abort": (rawSessionId) => requireSessions(ctx).abort(String(rawSessionId ?? "")),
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
		"sessions.archive": (rawSessionId) => requireSessions(ctx).archiveSession(String(rawSessionId ?? "")),
		"sessions.loadedResources": loadedResourcesHandler(ctx),
		"sessions.contextUsage": async (rawSessionId): Promise<ContextUsageSnapshot> => {
			const id = String(rawSessionId ?? "");
			const getMax = () => resolvePersistedSessionContextWindow(ctx, id);
			return resolveSessionContextUsage(requireSessions(ctx), id, getMax);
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
		return buildChildSessionSnapshot({
			sessionId: found.sessionId,
			botId: found.botId ?? found.botName ?? "ant",
			name: found.name,
			readOnly: found.readOnly,
			running: sessions.listActiveSessionRuntime().some((r) => r.sessionId === childId && r.streaming),
			childMessages,
		});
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
		const invalidOwner =
			!parent || !owner || owner.readOnly || owner.archived || archivedIds.includes(parent);
		if (invalidOwner || !child || child.readOnly)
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
