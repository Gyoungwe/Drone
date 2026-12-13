import type { AskRequest, PermissionRequest, SessionEvent } from "@drone/shared";
import type { BackendServices } from "../../create-backend";
import type * as T from "../types-telemetry";
import {
	applyMessageEnd,
	applyToolEnd,
	classifyAskKind,
	classifyPermissionKind,
	extractSkillSlugFromPath,
	finalizeActiveTurn,
	isRecordObj,
	type MutableTelemetryState,
	materializeTelemetry,
	nonNegInt,
	recordSkillHit,
	toMutableState,
} from "./session-telemetry-eval";
import {
	emptySessionTelemetry,
	readSessionTelemetry,
	sanitizeSessionId,
	writeSessionTelemetry,
} from "./session-telemetry-store";

export {
	classifyToolSource,
	evaluateRoutingVerdict,
	extractSkillSlugFromPath,
} from "./session-telemetry-eval";
export { createTelemetryHandlers } from "./session-telemetry-rpc";

const FLUSH_DEBOUNCE_MS = 400;

export interface SessionTelemetryCollector {
	attach(backend: Partial<BackendServices>): () => void;
	recordSessionMeta(sessionId: string, title?: string): void;
	recordEvent(sessionId: string, event: SessionEvent): void;
	recordAskRequest(req: AskRequest): void;
	recordAskResolved(sessionId: string, requestId: string, rejected?: boolean): void;
	recordPermissionRequest(req: PermissionRequest): void;
	recordPermissionResolved(sessionId: string, requestId: string, approved: boolean): void;
	recordProposalOutcome(
		sessionId: string,
		domain: "memory" | "knowledge",
		outcome: "adopted" | "dismissed",
	): void;
	syncFromStore(sessionId: string, record: T.SessionAcceptanceTelemetry): void;
	flush(sessionId?: string): void;
	dispose(): void;
}

const safeRun = (fn: () => void): void => {
	try {
		fn();
	} catch {
		// Zero-blocking telemetry guard: never disrupt the active session.
	}
};

interface CollectorStore {
	readonly agentDir: string;
	readonly sessions: Map<string, MutableTelemetryState>;
	readonly pendingTools: Map<string, { startedAt: number; skillRecorded: boolean }>;
	readonly pendingPrompts: Map<string, string>;
	readonly flushTimers: Map<string, ReturnType<typeof setTimeout>>;
	readonly unsubs: Array<() => void>;
}

function getOrLoadState(
	store: CollectorStore,
	rawId: string,
	title?: string,
): MutableTelemetryState | undefined {
	const sid = sanitizeSessionId(rawId);
	if (!sid) return undefined;
	let s = store.sessions.get(sid);
	if (!s) {
		let loaded: T.SessionAcceptanceTelemetry | null = null;
		try {
			loaded = readSessionTelemetry(store.agentDir, sid);
		} catch {
			loaded = null;
		}
		s = toMutableState(loaded ?? emptySessionTelemetry(sid, title));
		store.sessions.set(sid, s);
	}
	if (title?.trim()) s.title = title.trim().slice(0, 120);
	return s;
}

function flushSession(store: CollectorStore, sid: string): void {
	const timer = store.flushTimers.get(sid);
	if (timer) {
		clearTimeout(timer);
		store.flushTimers.delete(sid);
	}
	const s = store.sessions.get(sid);
	if (!s?.dirty) return;
	safeRun(() => {
		writeSessionTelemetry(store.agentDir, materializeTelemetry(s, new Date().toISOString()));
		s.dirty = false;
	});
}

function markSessionDirty(store: CollectorStore, sid: string, immediate = false): void {
	const s = store.sessions.get(sid);
	if (!s) return;
	s.dirty = true;
	if (immediate) {
		flushSession(store, sid);
		return;
	}
	if (store.flushTimers.has(sid)) return;
	const timer = setTimeout(() => flushSession(store, sid), FLUSH_DEBOUNCE_MS);
	timer.unref?.();
	store.flushTimers.set(sid, timer);
}

function applyRecallEvent(
	s: MutableTelemetryState,
	event: Extract<SessionEvent, { type: "context_recall" }>,
): void {
	const mem = nonNegInt(event.recall.durableCount) + nonNegInt(event.recall.observationCount);
	const know = nonNegInt(event.recall.knowledgeCount);
	if (mem > 0) {
		s.memory.recallTriggers += 1;
		s.memory.recalledItems += mem;
	}
	if (know > 0) {
		s.knowledge.recallTriggers += 1;
		s.knowledge.recalledNotes += know;
	}
}

function dispatchSessionEvent(store: CollectorStore, sid: string, event: SessionEvent): void {
	const s = getOrLoadState(store, sid);
	if (!s) return;
	if (event.type === "context_recall") {
		applyRecallEvent(s, event);
		markSessionDirty(store, s.sessionId);
		return;
	}
	if (event.type === "entry_appended" && isRecordObj(event.entry)) {
		const data = isRecordObj(event.entry.data) ? event.entry.data : undefined;
		if (
			event.entry.customType === "drone:capability/loaded/v1" &&
			data?.kind === "skill" &&
			typeof data.name === "string"
		) {
			recordSkillHit(s, data.name);
			markSessionDirty(store, s.sessionId);
		} else if (
			event.entry.customType === "memory-write-gate.v1" ||
			event.entry.customType === "drone:memory/proposal/v1"
		) {
			s.memory.proposalTriggers += 1;
			markSessionDirty(store, s.sessionId);
		}
		return;
	}
	if (event.type === "tool_execution_start") {
		const slug =
			event.toolName === "read" && isRecordObj(event.args)
				? extractSkillSlugFromPath(event.args.path ?? event.args.file_path ?? event.args.filePath)
				: undefined;
		store.pendingTools.set(event.toolCallId, { startedAt: Date.now(), skillRecorded: Boolean(slug) });
		if (slug) {
			recordSkillHit(s, slug);
			markSessionDirty(store, s.sessionId);
		}
		return;
	}
	if (event.type === "tool_execution_end") {
		const pending = store.pendingTools.get(event.toolCallId);
		store.pendingTools.delete(event.toolCallId);
		applyToolEnd(s, event, pending);
		markSessionDirty(store, s.sessionId);
		return;
	}
	if (event.type === "message_end" && isRecordObj(event.message)) {
		applyMessageEnd(s, event.message as Record<string, unknown>);
		markSessionDirty(store, s.sessionId);
		return;
	}
	if (event.type === "agent_end") {
		finalizeActiveTurn(s);
		markSessionDirty(store, s.sessionId, true);
	}
}

function attachBackendListeners(
	store: CollectorStore,
	collector: SessionTelemetryCollector,
	backend: Partial<BackendServices>,
): () => void {
	const local: Array<() => void> = [];
	const push = (fn?: () => void) => {
		if (fn) local.push(fn);
	};
	push(backend.sessions?.onEvent?.((sid, ev) => collector.recordEvent(sid, ev)));
	push(backend.sessions?.onAskRequest?.((req) => collector.recordAskRequest(req)));
	push(backend.sessions?.onAskResolved?.((r) => collector.recordAskResolved(r.sessionId, r.requestId)));
	push(backend.approvals?.onRequest?.((req) => collector.recordPermissionRequest(req)));
	push(
		backend.approvals?.onResolved?.((r) =>
			collector.recordPermissionResolved(r.sessionId, r.requestId, r.answered),
		),
	);
	store.unsubs.push(...local);
	return () => {
		for (const fn of local.splice(0)) safeRun(fn);
	};
}

function updatePrompt(
	store: CollectorStore,
	sid: string,
	reqId: string,
	action: { kind: T.ConfirmationKind } | { approved: boolean },
): void {
	safeRun(() => {
		if ("kind" in action) {
			const s = getOrLoadState(store, sid);
			if (!s) return;
			store.pendingPrompts.set(reqId, s.sessionId);
			s.confirmations.totalPrompts += 1;
			s.confirmations.byKind[action.kind] += 1;
			markSessionDirty(store, s.sessionId);
			return;
		}
		const targetId = store.pendingPrompts.get(reqId) ?? sanitizeSessionId(sid);
		store.pendingPrompts.delete(reqId);
		const s = targetId ? getOrLoadState(store, targetId) : undefined;
		if (!s) return;
		if (action.approved) s.confirmations.approvedCount += 1;
		else s.confirmations.rejectedCount += 1;
		markSessionDirty(store, s.sessionId);
	});
}

export function createSessionTelemetryCollector(agentDir: string): SessionTelemetryCollector {
	const store: CollectorStore = {
		agentDir,
		sessions: new Map(),
		pendingTools: new Map(),
		pendingPrompts: new Map(),
		flushTimers: new Map(),
		unsubs: [],
	};
	const collector: SessionTelemetryCollector = {
		recordSessionMeta: (sid, title) =>
			safeRun(() => {
				const s = getOrLoadState(store, sid, title);
				if (s) markSessionDirty(store, s.sessionId);
			}),
		recordEvent: (sid, event) => safeRun(() => dispatchSessionEvent(store, sid, event)),
		recordAskRequest: (req) => updatePrompt(store, req.sessionId, req.id, { kind: classifyAskKind(req) }),
		recordAskResolved: (sid, reqId, rejected = false) =>
			updatePrompt(store, sid, reqId, { approved: !rejected }),
		recordPermissionRequest: (req) =>
			updatePrompt(store, req.sessionId, req.id, { kind: classifyPermissionKind(req) }),
		recordPermissionResolved: (sid, reqId, approved) => updatePrompt(store, sid, reqId, { approved }),
		recordProposalOutcome: (sid, domain, outcome) =>
			safeRun(() => {
				const s = getOrLoadState(store, sid);
				if (!s) return;
				const target = domain === "memory" ? s.memory : s.knowledge;
				if (outcome === "adopted") target.adoptedCount += 1;
				else target.dismissedCount += 1;
				markSessionDirty(store, s.sessionId, true);
			}),
		syncFromStore: (sid, record) =>
			safeRun(() => {
				const id = sanitizeSessionId(sid);
				if (id) store.sessions.set(id, toMutableState(record));
			}),
		flush: (sid) => {
			if (sid) {
				const id = sanitizeSessionId(sid);
				if (id) flushSession(store, id);
				return;
			}
			for (const id of store.sessions.keys()) flushSession(store, id);
		},
		attach: (backend) => attachBackendListeners(store, collector, backend),
		dispose: () => {
			for (const fn of store.unsubs.splice(0)) safeRun(fn);
			collector.flush();
			for (const timer of store.flushTimers.values()) clearTimeout(timer);
			store.flushTimers.clear();
		},
	};
	return collector;
}
