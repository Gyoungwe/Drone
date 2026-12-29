import type { PermissionAnswer, PermissionRequest, PermissionResolved } from "@drone/shared";
import { sanitizeProviderError } from "@drone/shared";
import type { ApproveActionOptionPayload, PermissionDecision } from "@gyoungwe/drone-contracts/nsh-protocol";
import { createLogger } from "../log";
import {
	type BuiltContextualApproval,
	buildContextualApproval,
	type ResolvedContextualDecision,
	resolveOptionDecision,
} from "../permissions/contextual-options";
import { PermissionGate, type PermissionRequestMeta } from "../permissions/gate";

const log = createLogger("approvals");

/** A permission decision that may be persisted by the host after the gate opens. */
export interface ApprovalDecision {
	sessionId: string;
	requestId: string;
	answer: PermissionAnswer;
	title: string;
	meta?: PermissionRequestMeta;
	memoryPattern?: string;
}

const NON_PERSISTENT_SCENARIOS = new Set([
	"bash_irreversible",
	"protected_write",
	"bot_definition",
	"credential_grant",
	"resource_proposal",
	"ui_customization",
]);

function normalizeMemoryTitle(title: string, botName: string | undefined): string {
	const normalized = title.trim();
	if (!botName) return normalized;
	const prefix = `[${botName}] `;
	return normalized.startsWith(prefix) ? normalized.slice(prefix.length).trim() : normalized;
}

/**
 * The pattern a project-always answer writes to workspaces.json, or undefined when it stays in this
 * session: session-only requests (irreversible commands, download-and-run, unsplittable chains),
 * bot confirmations and requests without gate metadata never reach the project memory.
 */
export function projectMemoryPattern(decision: ApprovalDecision): string | undefined {
	const { answer, meta, title, memoryPattern } = decision;
	if (answer !== "allowAlways" || !meta || meta.sessionOnly || meta.explicit) return undefined;
	if (meta.scenario && NON_PERSISTENT_SCENARIOS.has(meta.scenario)) return undefined;
	if (memoryPattern) return normalizeMemoryTitle(memoryPattern, meta.source?.botName);
	return title ? normalizeMemoryTitle(title, meta.source?.botName) : undefined;
}

export interface ContextualRespondResult {
	readonly ok: true;
	readonly sessionId: string;
	readonly decision: ResolvedContextualDecision;
}

export interface ContextualRespondError {
	readonly ok: false;
	readonly code: "NOT_FOUND" | "INVALID_ARGS";
	readonly error: string;
}

export interface ApprovalServiceOptions {
	/** Called after a durable allowAlways decision has released the gate. */
	onDecision?: (decision: ApprovalDecision) => void;
}

type PermissionRequestHandler = (request: PermissionRequest) => void;
type PermissionResolvedHandler = (result: PermissionResolved) => void;

function attachContextualFields(
	request: PermissionRequest,
	built: BuiltContextualApproval,
): PermissionRequest {
	return {
		...request,
		...(built.explicit ? { explicit: true } : {}),
		...(built.sessionOnly ? { sessionOnly: true } : {}),
		scenario: built.scenario,
		intentSummary: built.intentSummary,
		options: built.options,
		allowDenyFeedback: built.allowDenyFeedback,
		...(built.credentialContext ? { credentialContext: built.credentialContext } : {}),
		...(built.resourceProposalContext ? { resourceProposalContext: built.resourceProposalContext } : {}),
	};
}

function isExplicitOnlyApproval(built: BuiltContextualApproval | undefined): boolean {
	return Boolean(
		built &&
			(built.explicit ||
				built.scenario === "bash_irreversible" ||
				built.scenario === "protected_write" ||
				built.scenario === "bot_definition" ||
				built.scenario === "resource_proposal" ||
				built.scenario === "ui_customization"),
	);
}

function legacyEffectFor(
	built: BuiltContextualApproval | undefined,
	answer: PermissionAnswer,
): ResolvedContextualDecision["option"]["effect"] {
	if (built?.scenario === "resource_proposal") {
		if (answer === "deny") return "resource_dismiss_session";
		const primary = built.options.find((o) => o.effect !== "resource_dismiss_session" && o.effect !== "deny");
		return primary?.effect ?? "allow_once";
	}
	if (answer === "deny") return "deny";
	if (built?.scenario === "credential_grant") {
		return answer === "allowAlways" ? "grant_credential_global" : "grant_credential_project";
	}
	if (isExplicitOnlyApproval(built)) return "allow_once";
	if (built && NON_PERSISTENT_SCENARIOS.has(built.scenario)) {
		return answer === "allowSession" ? "allow_session_exact" : "allow_once";
	}
	if (answer === "allowSession") return "allow_session_exact";
	return answer === "allowAlways" ? "allow_project_rule" : "allow_once";
}

function notifyContextualOutcome(
	meta: PermissionRequestMeta | undefined,
	outcome: Parameters<NonNullable<PermissionRequestMeta["onContextualOutcome"]>>[0],
): void {
	if (!meta?.onContextualOutcome) return;
	try {
		meta.onContextualOutcome(outcome);
	} catch (error) {
		log.error(
			"permission outcome callback failed",
			sanitizeProviderError(error instanceof Error ? error.message : String(error)),
		);
	}
}

/**
 * Host-owned permission approval registry.
 *
 * The service owns the per-session gates and the request/resolution event
 * fan-out. Desktop and future hosts consume the same registry through
 * BackendServices without constructing or discovering gates themselves.
 */
export class ApprovalService {
	private readonly gates = new Map<string, PermissionGate>();
	private readonly contextual = new Map<string, BuiltContextualApproval>();
	private readonly requestHandlers = new Set<PermissionRequestHandler>();
	private readonly resolvedHandlers = new Set<PermissionResolvedHandler>();

	constructor(private readonly options: ApprovalServiceOptions = {}) {}

	/** Create a gate whose requests are published through this service. */
	createGate(): PermissionGate {
		return new PermissionGate(
			(request) => this.dispatchRequest(request),
			(result) => this.dispatchResolved(result),
			() => this.requestHandlers.size > 0,
		);
	}

	/** Register the gate after the SDK session has received its definitive id. */
	register(sessionId: string, gate: PermissionGate): void {
		this.gates.set(sessionId, gate);
	}

	/** Dispose and remove one session's pending approvals. */
	remove(sessionId: string): void {
		const gate = this.gates.get(sessionId);
		if (!gate) return;
		for (const pending of gate.listPending()) this.contextual.delete(pending.id);
		gate.dispose();
		this.gates.delete(sessionId);
	}

	/** Immediately cancel all pending approvals for `sessionId` (e.g. on abort) and notify observers. */
	cancelSession(sessionId: string): number {
		return this.gates.get(sessionId)?.cancelPending() ?? 0;
	}

	/** Read all pending requests for host observers and remote control. */
	listPending(): PermissionRequest[] {
		return [...this.gates.values()].flatMap((gate) =>
			gate.listPending().map((req) => {
				const built = this.ensureContextual(req, gate.getRequest(req.id)?.meta);
				return attachContextualFields(req, built);
			}),
		);
	}

	/** Internal session bridge used by the subagent panel while it migrates off the façade. */
	getGate(sessionId: string): PermissionGate | undefined {
		return this.gates.get(sessionId);
	}

	onRequest(handler: PermissionRequestHandler): () => void {
		this.requestHandlers.add(handler);
		return () => this.requestHandlers.delete(handler);
	}

	onResolved(handler: PermissionResolvedHandler): () => void {
		this.resolvedHandlers.add(handler);
		return () => this.resolvedHandlers.delete(handler);
	}

	/**
	 * Resolve one pending approval. Session and project answers also release queued requests with the
	 * same title; every request that left the gate is reported resolved.
	 */
	respond(requestId: string, answer: PermissionAnswer): string | undefined {
		for (const gate of this.gates.values()) {
			const request = gate.getRequest(requestId);
			if (!request) continue;
			const pending = gate.listPending().find((item) => item.id === requestId);
			const built =
				this.contextual.get(requestId) ??
				(pending ? this.ensureContextual(pending, request.meta) : undefined);
			notifyContextualOutcome(request.meta, {
				requestId,
				allowed: answer !== "deny",
				effect: legacyEffectFor(built, answer),
			});
			const gateAnswer: PermissionAnswer =
				answer !== "deny" && isExplicitOnlyApproval(built) ? "allow" : answer;
			const effectiveMeta: PermissionRequestMeta | undefined = request.meta
				? {
						...request.meta,
						...(built?.explicit ? { explicit: true } : {}),
						...(built?.sessionOnly ? { sessionOnly: true } : {}),
						...(built?.scenario ? { scenario: built.scenario } : {}),
					}
				: undefined;
			return this.settleGate(gate, requestId, gateAnswer, request.title, effectiveMeta, {
				requestedAnswer: answer,
			});
		}
		return undefined;
	}

	/**
	 * Resolve one pending approval using a server-verified contextual `optionId`.
	 * Ignores client-supplied effects and enforces anti-escalation invariants.
	 */
	respondContextual(
		requestId: string,
		payload: ApproveActionOptionPayload,
	): ContextualRespondResult | ContextualRespondError {
		for (const gate of this.gates.values()) {
			const request = gate.getRequest(requestId);
			if (!request) continue;
			const pending = gate.listPending().find((item) => item.id === requestId);
			const built =
				this.contextual.get(requestId) ??
				(pending ? this.ensureContextual(pending, request.meta) : undefined);
			if (!built) return { ok: false, code: "NOT_FOUND", error: "Approval expired" };
			const resolved = resolveOptionDecision(built, payload);
			if (!resolved.ok) return { ok: false, code: "INVALID_ARGS", error: resolved.error };
			const { decision } = resolved;
			notifyContextualOutcome(request.meta, {
				requestId,
				allowed: decision.allowed,
				optionId: decision.option.id,
				effect: decision.option.effect,
				...(decision.feedback ? { feedback: decision.feedback } : {}),
				...(decision.extraConsumerIds ? { extraConsumerIds: decision.extraConsumerIds } : {}),
			});
			const effectiveMeta: PermissionRequestMeta | undefined = request.meta
				? {
						...request.meta,
						...(built.explicit ? { explicit: true } : {}),
						...(built.sessionOnly ? { sessionOnly: true } : {}),
						...(built.scenario ? { scenario: built.scenario } : {}),
					}
				: undefined;
			const sessionId = this.settleGate(gate, requestId, decision.answer, request.title, effectiveMeta, {
				memoryPattern: decision.memoryPattern,
			});
			return { ok: true, sessionId, decision };
		}
		return { ok: false, code: "NOT_FOUND", error: "Approval expired" };
	}

	/** Legacy wire decision mapping for non-contextual fallbacks. */
	static wireDecisionFor(answer: PermissionAnswer): PermissionDecision {
		if (answer === "deny") return "deny";
		if (answer === "allowAlways") return "always";
		return answer === "allowSession" ? "session" : "once";
	}

	dispose(): void {
		for (const gate of this.gates.values()) gate.dispose();
		this.gates.clear();
		this.contextual.clear();
		this.requestHandlers.clear();
		this.resolvedHandlers.clear();
	}

	private settleGate(
		gate: PermissionGate,
		requestId: string,
		answer: PermissionAnswer,
		title: string,
		meta: PermissionRequestMeta | undefined,
		extra?: { memoryPattern?: string; requestedAnswer?: PermissionAnswer },
	): string {
		const before = gate.listPending().map((pending) => pending.id);
		gate.respond(requestId, answer);
		const sessionId = gate.getSessionId();
		const resolvedIds = before.filter((id) => !gate.getRequest(id));
		for (const id of resolvedIds) {
			this.contextual.delete(id);
			this.dispatchResolved({ sessionId, requestId: id, answered: true, answer });
		}
		if ((extra?.requestedAnswer ?? answer) === "allowAlways") {
			this.options.onDecision?.({
				sessionId,
				requestId,
				answer,
				title,
				meta,
				...(extra?.memoryPattern ? { memoryPattern: extra.memoryPattern } : {}),
			});
		}
		return sessionId;
	}

	private ensureContextual(
		request: PermissionRequest,
		meta: PermissionRequestMeta | undefined,
	): BuiltContextualApproval {
		const existing = this.contextual.get(request.id);
		if (existing) return existing;
		const built = buildContextualApproval({
			title: request.title,
			message: request.message,
			kind: meta?.kind ?? request.kind,
			explicit: meta?.explicit ?? request.explicit,
			sessionOnly: meta?.sessionOnly ?? request.sessionOnly,
			sessionScope: meta?.sessionScope ?? request.sessionScope,
			scenario: meta?.scenario ?? request.scenario,
			intentSummary: meta?.intentSummary ?? request.intentSummary,
			allowDenyFeedback: meta?.allowDenyFeedback ?? request.allowDenyFeedback,
			credentialContext: meta?.credentialContext ?? request.credentialContext,
			resourceProposalContext: meta?.resourceProposalContext ?? request.resourceProposalContext,
			mcpServer: meta?.mcpServer,
			mcpTool: meta?.mcpTool,
			mcpReadOnly: meta?.mcpReadOnly,
			irreversible: meta?.irreversible,
			protectedWrite: meta?.protectedWrite,
			projectName: meta?.projectName,
		});
		this.contextual.set(request.id, built);
		return built;
	}

	private dispatchRequest(request: PermissionRequest): void {
		const gate = this.gates.get(request.sessionId);
		const meta =
			gate?.getRequest(request.id)?.meta ??
			[...this.gates.values()].map((g) => g.getRequest(request.id)?.meta).find(Boolean);
		const enriched = attachContextualFields(request, this.ensureContextual(request, meta));
		for (const handler of this.requestHandlers) {
			try {
				handler(enriched);
			} catch (error) {
				// Other observers must still receive this request.
				log.error(
					"permission request observer failed",
					sanitizeProviderError(error instanceof Error ? error.message : String(error)),
				);
			}
		}
	}

	private dispatchResolved(result: PermissionResolved): void {
		this.contextual.delete(result.requestId);
		for (const handler of this.resolvedHandlers) {
			try {
				handler(result);
			} catch (error) {
				// Other observers must still remove the resolved request.
				log.error(
					"permission resolution observer failed",
					sanitizeProviderError(error instanceof Error ? error.message : String(error)),
				);
			}
		}
	}
}
