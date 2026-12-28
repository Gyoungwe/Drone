import { readFile } from "node:fs/promises";
import type { SessionMeta } from "@drone/shared";
import { type NshHostContext, NshHostError, type RpcHandler, type SessionsListFilter } from "../types";
import { workspacePath } from "./workspace";

export function validateThinkingLevel(level: unknown): asserts level is string | undefined {
	if (
		level !== undefined &&
		(typeof level !== "string" ||
			!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level))
	)
		throw new NshHostError("INVALID_ARGS", "Invalid thinking level");
}

export function parseSessionsListFilter(raw: unknown): SessionsListFilter | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid sessions.list filter");
	const input = raw as Record<string, unknown>;
	if (input.cwd !== undefined && typeof input.cwd !== "string")
		throw new NshHostError("INVALID_ARGS", "Invalid cwd filter");
	if (input.includeArchived !== undefined && typeof input.includeArchived !== "boolean")
		throw new NshHostError("INVALID_ARGS", "Invalid includeArchived filter");
	return {
		...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
		...(input.includeArchived !== undefined ? { includeArchived: input.includeArchived } : {}),
	};
}

const MAX_SESSION_TITLE_LENGTH = 120;

export interface SessionSnapshotView {
	sessions: NonNullable<NshHostContext["backend"]["sessions"]>;
	metas: SessionMeta[];
	live: Set<string>;
	find: (id: unknown) => SessionMeta;
}

export type SessionSnapshotFn = () => Promise<SessionSnapshotView>;

function requireSessionId(raw: unknown): string {
	const id = typeof raw === "string" ? raw.trim() : "";
	if (!id) throw new NshHostError("INVALID_ARGS", "Session ID is required");
	return id;
}

function normalizeTitle(raw: unknown): string {
	if (typeof raw !== "string") throw new NshHostError("INVALID_ARGS", "Session title must be a string");
	const title = raw.replaceAll(/[\r\n]+/g, " ").trim();
	if (!title || title.length > MAX_SESSION_TITLE_LENGTH) {
		throw new NshHostError(
			"INVALID_ARGS",
			`Session title must be 1 to ${MAX_SESSION_TITLE_LENGTH} characters`,
		);
	}
	return title;
}

async function resolveMovedSessionId(
	sessions: NonNullable<NshHostContext["backend"]["sessions"]>,
	movedFile: string | undefined,
	fallbackId: string,
): Promise<string> {
	if (movedFile) {
		try {
			const firstLine = (await readFile(movedFile, "utf8")).split("\n", 1)[0] ?? "";
			const header = JSON.parse(firstLine) as { type?: unknown; id?: unknown };
			if (header.type === "session" && typeof header.id === "string" && header.id.trim()) {
				return header.id;
			}
		} catch {
			// Fall back to persisted session index when mocked file is not on disk.
		}
		const persisted = await sessions.listAllSessions().catch(() => []);
		const match = persisted.find((item) => item.sessionFile === movedFile);
		if (match?.sessionId) return match.sessionId;
	}
	return fallbackId;
}

export function sessionManageHandlers(
	ctx: NshHostContext,
	snapshot: SessionSnapshotFn,
	fresh: Map<string, SessionMeta>,
): Record<string, RpcHandler> {
	return {
		"sessions.rename": async (rawSessionId, rawTitle): Promise<{ sessionId: string; title: string }> => {
			const sessionId = requireSessionId(rawSessionId);
			const title = normalizeTitle(rawTitle);
			const view = await snapshot();
			const meta = view.find(sessionId);
			const isLive = view.live.has(meta.sessionId);
			if (meta.readOnly || (!isLive && !meta.sessionFile)) {
				throw new NshHostError("SESSION_READ_ONLY", "Read-only session");
			}
			if (isLive) {
				await view.sessions.setSessionName(meta.sessionId, title);
			} else if (meta.sessionFile) {
				if (ctx.backend.sessionEngine?.openManager) {
					ctx.backend.sessionEngine.openManager(meta.sessionFile).appendSessionInfo(title);
					view.sessions.invalidateListCache?.();
				} else {
					await view.sessions.openSession(meta.sessionFile);
					await view.sessions.setSessionName(meta.sessionId, title);
				}
			}
			const cached = fresh.get(meta.sessionId);
			if (cached) fresh.set(meta.sessionId, { ...cached, name: title });
			ctx.telemetry?.recordSessionMeta(meta.sessionId, title);
			return { sessionId: meta.sessionId, title };
		},

		"sessions.delete": async (rawSessionId): Promise<{ deleted: true; sessionId: string }> => {
			const sessionId = requireSessionId(rawSessionId);
			const view = await snapshot();
			const meta = view.find(sessionId);
			if (meta.readOnly) throw new NshHostError("SESSION_READ_ONLY", "Read-only session");
			if (typeof view.sessions.deleteSession !== "function") {
				throw new NshHostError("SERVICE_UNAVAILABLE", "Session deletion is unavailable");
			}
			await view.sessions.deleteSession(meta.sessionId, meta.sessionFile);
			fresh.delete(meta.sessionId);
			ctx.activityTracker?.clearSession(meta.sessionId);
			return { deleted: true, sessionId: meta.sessionId };
		},

		"sessions.moveToProject": async (
			rawSessionId,
			rawTargetCwd,
		): Promise<{ sessionId: string; cwd: string }> => {
			const sessionId = requireSessionId(rawSessionId);
			const rawCwd = typeof rawTargetCwd === "string" ? rawTargetCwd.trim() : "";
			if (!rawCwd) throw new NshHostError("INVALID_ARGS", "Target project directory is required");
			const view = await snapshot();
			const meta = view.find(sessionId);
			if (meta.readOnly || !meta.sessionFile) {
				throw new NshHostError("SESSION_READ_ONLY", "Read-only session");
			}
			if (typeof view.sessions.moveSessionToProject !== "function") {
				throw new NshHostError("SERVICE_UNAVAILABLE", "Session move is unavailable");
			}
			const safeTargetCwd = await workspacePath(ctx, rawCwd);
			const moved = await view.sessions.moveSessionToProject(meta.sessionId, meta.sessionFile, safeTargetCwd);
			const nextSessionId = await resolveMovedSessionId(view.sessions, moved?.sessionFile, meta.sessionId);
			if (nextSessionId !== meta.sessionId) ctx.activityTracker?.clearSession(meta.sessionId);
			const cached = fresh.get(meta.sessionId);
			if (cached) {
				fresh.delete(meta.sessionId);
				fresh.set(nextSessionId, {
					...cached,
					sessionId: nextSessionId,
					cwd: safeTargetCwd,
					...(moved?.sessionFile ? { sessionFile: moved.sessionFile } : {}),
				});
			}
			return { sessionId: nextSessionId, cwd: safeTargetCwd };
		},
	};
}
