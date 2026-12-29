import { createLogger } from "../log";
import { notifySessionAbortStarted } from "../nsh-host/events-bridge-abort-gate";
import { DEFAULT_MCP_ABORT_GRACE_MS, hostMcpTransportPool } from "../session-engine/mcp-transport-pool";
import type { SessionControlHost } from "./session-control";

const log = createLogger("backend");

export const DEFAULT_ABORT_WAIT_FOR_IDLE_MS = 1_500;

export interface AbortSessionResult {
	readonly ok: true;
	readonly forced?: true;
}

export interface AbortSessionOptions {
	readonly waitForIdleTimeoutMs?: number;
	readonly mcpGraceMs?: number;
	readonly mcpPool?: {
		abortScopeInFlight(scopeOrSessionId: string, graceMs?: number): Promise<unknown>;
	};
}

function clearPendingSessionQueues(host: SessionControlHost, sessionId: string): void {
	const entry = host.registry.get(sessionId);
	if (!entry || !host.pendingQueue) return;
	const hasQueued =
		host.pendingQueue.count(sessionId) > 0 ||
		(typeof entry.session.getSteeringMessages === "function" &&
			entry.session.getSteeringMessages().length > 0) ||
		(typeof entry.session.getFollowUpMessages === "function" &&
			entry.session.getFollowUpMessages().length > 0);
	if (hasQueued) host.pendingQueue.clear(entry.session);
}

async function raceAbortWithDeadline(
	sessionId: string,
	settleAll: Promise<{ readonly timedOut: false; readonly forcedChild: boolean }>,
	waitForIdleTimeoutMs: number,
	onTimeout: () => void,
): Promise<AbortSessionResult> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<{ readonly timedOut: true; readonly forcedChild: false }>((resolve) => {
		timer = setTimeout(
			() => {
				onTimeout();
				resolve({ timedOut: true, forcedChild: false });
			},
			Math.max(0, waitForIdleTimeoutMs),
		);
		timer.unref?.();
	});
	try {
		const outcome = await Promise.race([settleAll, deadline]);
		if (outcome.timedOut) {
			void settleAll.catch(() => undefined);
			log.warn("session abort waitForIdle timed out; finishing cleanup in background", sessionId, {
				waitForIdleTimeoutMs,
			});
			return { ok: true, forced: true };
		}
		return outcome.forcedChild ? { ok: true, forced: true } : { ok: true };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Full-chain cascading session abort:
 * 0. Marks the session aborting at 0ms so `events-bridge` suppresses stale frames immediately.
 * 1. Cancels pending approvals, asks, commands, and model-wait timers synchronously.
 * 2. Recursively cascades abort to all live child/descendant sessions (cycle-safe).
 * 3. Cancels in-flight MCP calls & lazy cold starts, force-killing stubborn transports after `mcpGraceMs`.
 * 4. Runs `sessionEngine.abort` under a bounded `waitForIdleTimeoutMs` (default 1500ms) race.
 */
export async function abortRegisteredSession(
	host: SessionControlHost,
	commands: Map<string, Set<AbortController>>,
	sessionId: string,
	options: AbortSessionOptions = {},
	visited = new Set<string>(),
): Promise<AbortSessionResult> {
	if (visited.has(sessionId)) return { ok: true };
	visited.add(sessionId);

	notifySessionAbortStarted(sessionId);
	for (const command of commands.get(sessionId) ?? []) command.abort(new Error("Session command cancelled"));
	host.modelWait.cleanup(sessionId);
	host.approvals?.cancelSession(sessionId);

	const entry = host.registry.get(sessionId);
	entry?.questionGate?.cancelAll();

	const children = host.registry
		.list()
		.filter(
			(candidate) => candidate.parentSessionId === sessionId && !visited.has(candidate.session.sessionId),
		);
	const mcpPool = options.mcpPool ?? hostMcpTransportPool;
	const mcpGraceMs = options.mcpGraceMs ?? DEFAULT_MCP_ABORT_GRACE_MS;
	const waitForIdleTimeoutMs = options.waitForIdleTimeoutMs ?? DEFAULT_ABORT_WAIT_FOR_IDLE_MS;

	const childAborts = Promise.all(
		children.map((child) =>
			abortRegisteredSession(host, commands, child.session.sessionId, options, visited).catch(
				(): AbortSessionResult => ({ ok: true, forced: true }),
			),
		),
	);
	const mcpAbort = Promise.resolve()
		.then(() => mcpPool.abortScopeInFlight(sessionId, mcpGraceMs))
		.catch((error: unknown) => {
			log.warn("mcp abort failed", sessionId, { error: String(error) });
		});

	if (!entry) {
		const childResults = await childAborts;
		await mcpAbort;
		return childResults.some((r) => r.forced) ? { ok: true, forced: true } : { ok: true };
	}

	entry.wakeupSuppressed = true;
	log.info("abort", sessionId);
	clearPendingSessionQueues(host, sessionId);

	let timedOut = false;
	const engineAbort = Promise.resolve()
		.then(() => host.sessionEngine.abort(entry.session))
		.catch((error: unknown) => {
			if (timedOut) {
				log.warn("background session abort failed", sessionId, { error: String(error) });
				return;
			}
			throw error;
		});
	const settleAll = Promise.all([engineAbort, mcpAbort, childAborts]).then(([, , childResults]) => ({
		timedOut: false as const,
		forcedChild: childResults.some((r) => r.forced),
	}));
	return raceAbortWithDeadline(sessionId, settleAll, waitForIdleTimeoutMs, () => {
		timedOut = true;
	});
}
