import type { SessionEvent } from "@drone/shared";
import { observeInbox } from "../session/durable-inbox";
import type { PendingQueueCoordinator } from "../session/pending-queue";
import type { SessionRegistry } from "../session/registry";
import type { AgentSession } from "../session-engine/sdk";
import { ToolManifest } from "../tools/manifest";

export interface LiveSubagentRegistrationInput {
	session: AgentSession;
	cwd: string;
	parentSessionId: string;
	botName: string;
	runId: string;
}

export interface LiveSubagentRegistrationDeps {
	registry: SessionRegistry;
	sessionTools: Map<string, ToolManifest>;
	pendingQueue?: PendingQueueCoordinator<AgentSession>;
	emitEvent(sessionId: string, event: SessionEvent): void;
}

/** Register the single SDK session owned by a live pi-bots run with the host session services. */
export function registerLiveSubagentSession(
	deps: LiveSubagentRegistrationDeps,
	input: LiveSubagentRegistrationInput,
): () => void {
	const { session } = input;
	const existing = deps.registry.get(session.sessionId);
	if (existing) {
		if (
			existing.session === session &&
			existing.sessionKind === "subagent" &&
			existing.parentSessionId === input.parentSessionId &&
			existing.runId === input.runId
		)
			return () => undefined;
		throw new Error(`Session ${session.sessionId} is already registered by another owner`);
	}
	const tools = new ToolManifest(session);
	deps.sessionTools.set(session.sessionId, tools);
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "queue_update" && deps.pendingQueue) {
			const projected = deps.pendingQueue.observeSdkQueueUpdate(session.sessionId, event);
			if (projected) deps.emitEvent(session.sessionId, projected);
			return;
		}
		observeInbox(session.sessionFile, event);
		if (event.type === "agent_settled") deps.pendingQueue?.reconcileSettled(session);
		deps.emitEvent(session.sessionId, event);
	});
	try {
		deps.registry.addLiveSubagent({
			session,
			cwd: input.cwd,
			sessionKind: "subagent",
			parentSessionId: input.parentSessionId,
			botName: input.botName,
			runId: input.runId,
			unsubscribe,
		});
	} catch (error) {
		unsubscribe();
		deps.sessionTools.delete(session.sessionId);
		throw error;
	}
	return () => {
		deps.registry.delete(session.sessionId);
		deps.sessionTools.delete(session.sessionId);
		deps.pendingQueue?.forget(session.sessionId);
	};
}
