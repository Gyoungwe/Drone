import { createLogger } from "../log";
import type { SessionControlHost } from "./session-control";

const log = createLogger("backend");

export async function abortRegisteredSession(
	host: SessionControlHost,
	commands: Map<string, Set<AbortController>>,
	sessionId: string,
): Promise<void> {
	for (const command of commands.get(sessionId) ?? []) command.abort(new Error("Session command cancelled"));
	host.modelWait.cleanup(sessionId);
	const entry = host.registry.get(sessionId);
	if (!entry) return;
	entry.wakeupSuppressed = true;
	log.info("abort", sessionId);
	if (
		host.pendingQueue &&
		(host.pendingQueue.count(sessionId) > 0 ||
			(typeof entry.session.getSteeringMessages === "function" &&
				entry.session.getSteeringMessages().length > 0) ||
			(typeof entry.session.getFollowUpMessages === "function" &&
				entry.session.getFollowUpMessages().length > 0))
	) {
		host.pendingQueue.clear(entry.session);
	}
	await host.sessionEngine.abort(entry.session);
}
