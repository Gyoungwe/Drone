import { homedir } from "node:os";
import { normalize, relative, sep } from "node:path";
import { insidePath } from "../../session-engine/package-allowlist";
import {
	type LoadedResourceFile,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
	type SessionLoadedResources,
} from "../types";

function describeFile(path: string, cwd: string, agentDir: string, home: string): LoadedResourceFile {
	const normalized = normalize(path);
	const scope = insidePath(agentDir, normalized)
		? "global"
		: insidePath(cwd, normalized)
			? "project"
			: "ancestor";
	return { path: normalized, displayPath: homeRelative(normalized, home), scope };
}

/** `~`-relative display path; `insidePath`/`relative` compare per platform (case-insensitive on Windows). */
function homeRelative(path: string, home: string): string {
	if (!home || !insidePath(home, path)) return path;
	const rel = relative(normalize(home), path);
	return rel ? `~${sep}${rel}` : "~";
}
/** `sessions.loadedResources(sessionId)`: read-only view of the files the live session loaded. */
export function loadedResourcesHandler(ctx: NshHostContext, home = homedir()): RpcHandler {
	return async (rawSessionId): Promise<SessionLoadedResources> => {
		const sessionId = typeof rawSessionId === "string" ? rawSessionId : "";
		const sessions = ctx.backend.sessions;
		if (!sessionId) throw new NshHostError("INVALID_ARGS", "Session id required");
		if (!sessions) throw new NshHostError("SERVICE_UNAVAILABLE", "Sessions unavailable");
		if (!sessions.listActiveSessionRuntime().some((rt) => rt.sessionId === sessionId))
			throw new NshHostError("NOT_FOUND", "Session is not loaded");
		const loaded = await sessions.getLoadedResources(sessionId);
		const cwd = loaded.cwd ?? ctx.defaultCwd;
		const file = (path: string) => describeFile(path, cwd, ctx.agentDir, home);
		return {
			sessionId,
			cwd,
			projectTrusted: loaded.projectTrusted ?? false,
			contextFiles: (loaded.contextFiles ?? []).map((item) => file(item.path)),
			...(loaded.systemPromptSource ? { systemPromptSource: file(loaded.systemPromptSource) } : {}),
			appendSystemPromptSources: (loaded.appendSystemPromptSources ?? []).map(file),
			extensionErrors: loaded.extensionErrors.map((item) => ({ path: item.path, error: item.error })),
		};
	};
}
