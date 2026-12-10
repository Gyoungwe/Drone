import type { SessionMeta } from "@drone/shared";
import { isSubagentSessionPath } from "../tools/subagent/runner";
import type { SessionHost } from "./session-host";

function time(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** List child sessions from the live registry and pi-bots' persisted run index. */
export async function listSubagentSessionsOnHost(
	host: SessionHost,
	parentSessionId?: string,
): Promise<SessionMeta[]> {
	const live = host.registry.listSubagents(parentSessionId).map((entry) => host.registry.toMeta(entry));
	const liveIds = new Set(live.map((meta) => meta.sessionId));
	const [runs, allSessions] = await Promise.all([
		host.bots.store().then((store) => store.listRunRecords({}, host.bots.agentDir())),
		host.listAllSessions(),
	]);
	const sessionsById = new Map(allSessions.map((meta) => [meta.sessionId, meta]));
	const historical = runs.flatMap((run): SessionMeta[] => {
		if (liveIds.has(run.sessionId) || !run.sessionFile || !isSubagentSessionPath(run.sessionFile)) return [];
		if (parentSessionId !== undefined && run.parentSessionId !== parentSessionId) return [];
		const existing = sessionsById.get(run.sessionId);
		const createdAt = time(run.startedAt) ?? existing?.createdAt ?? Date.now();
		return [
			{
				sessionId: run.sessionId,
				sessionFile: run.sessionFile,
				cwd: run.cwd,
				sessionKind: "subagent",
				...(run.parentSessionId ? { parentSessionId: run.parentSessionId } : {}),
				botName: run.to,
				runId: run.runId,
				active: existing?.active ?? false,
				readOnly: true,
				messageCount: existing?.messageCount ?? 0,
				createdAt,
				...(time(run.finishedAt) ? { modifiedAt: time(run.finishedAt) } : {}),
			},
		];
	});
	return [...live, ...historical].sort((a, b) => b.createdAt - a.createdAt);
}

/** Reuse a registered live AgentSession; otherwise open its persisted file read-only. */
export async function openSubagentSessionOnHost(host: SessionHost, sessionId: string): Promise<SessionMeta> {
	const live = host.registry.get(sessionId);
	if (live?.sessionKind === "subagent") return host.registry.toMeta(live);
	const [runs, sessions] = await Promise.all([
		host.bots.store().then((store) => store.listRunRecords({}, host.bots.agentDir())),
		host.listAllSessions(),
	]);
	const run = runs.find((item) => item.sessionId === sessionId);
	const file =
		run?.sessionFile ??
		sessions.find((meta) => meta.sessionId === sessionId && meta.sessionFile)?.sessionFile;
	if (!file || !isSubagentSessionPath(file)) throw new Error(`Subagent session not found: ${sessionId}`);
	const opened = await host.openSession(file);
	const entry = host.registry.get(opened.sessionId);
	if (!entry) return { ...opened, sessionKind: "subagent", readOnly: true };
	entry.sessionKind = "subagent";
	entry.parentSessionId = run?.parentSessionId;
	entry.botName = run?.to;
	entry.runId = run?.runId;
	entry.readOnly = true;
	return host.registry.toMeta(entry);
}
