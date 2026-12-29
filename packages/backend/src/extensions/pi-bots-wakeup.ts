import type { SessionEvent } from "@drone/shared";
import type { BotHostRuntime } from "../bots/host-runtime";
import { createLogger } from "../log";
import { isMarkedIsolated } from "../nsh-host/handlers/research-plans-board-project";
import { persistReceipt, resolveReceiptContext } from "../nsh-host/receipt-store";
import type { ChildBatchMemberRegistration, ChildBatchWakeupMeta } from "../services/child-batch-barrier";
import { notifyBatchProgress, wakeParentWithBatch } from "../services/child-batch-meta";
import type { SessionRegistry } from "../session/registry";
import type { EventBus } from "../session-engine/sdk";
import { getChildEventCaller } from "./child-event-bus";
import { PI_BOTS_BATCH_SETTLED_TOPIC, PI_BOTS_EVENTS } from "./pi-bots-events";
import type { PiBotsHandoffRecord, PiBotsRunRecord } from "./pi-bots-store";
import {
	formatWakeupSummary,
	type ReceiptVerification,
	resolveWakeupTrustTier,
	safeWakeupText as safeText,
} from "./pi-bots-wakeup-format";

type RunEvent = {
	v: 1;
	runId: string;
	dispatchId: string;
	sessionId: string;
	sessionFile?: string;
	state: PiBotsRunRecord["state"];
	outcome?: PiBotsRunRecord["outcome"];
	revision: number;
	activitySeq?: number;
	handoffId?: string;
	[key: string]: unknown;
};

type LifecycleDeps = {
	bots: BotHostRuntime;
	registry?: SessionRegistry;
	boundSessionId?: () => string | undefined;
	emitSessionEvent?: (sessionId: string, event: SessionEvent) => void;
	wakeParentSession?: (
		sessionId: string,
		key: string,
		summary: string,
		batchMeta?: ChildBatchWakeupMeta,
	) => Promise<boolean>;
	registerBatchMember?: (input: ChildBatchMemberRegistration) => void;
	recordBatchHeartbeat?: (runId: string) => void;
};

const log = createLogger("pi-bots-wakeup");
const RUN_STATES = new Set("queued running stalled parked needs_input paused finished cancelled".split(" "));

function parseRunEvent(value: unknown): RunEvent | undefined {
	if (!value || typeof value !== "object") return undefined;
	const r = value as Record<string, unknown>;
	const ok =
		r.v === 1 &&
		typeof r.runId === "string" &&
		typeof r.dispatchId === "string" &&
		typeof r.sessionId === "string" &&
		typeof r.revision === "number" &&
		Number.isSafeInteger(r.revision) &&
		typeof r.state === "string" &&
		RUN_STATES.has(r.state);
	return ok ? (r as RunEvent) : undefined;
}

function lifecycleState(
	run: PiBotsRunRecord,
): "running" | "blocked" | "completed" | "stopped_without_report" | "failed" | "cancelled" {
	if (run.outcome === "cancelled" || run.state === "cancelled") return "cancelled";
	if (run.outcome === "failed") return "failed";
	if (run.outcome === "stopped_without_report") return "stopped_without_report";
	if (
		run.outcome === "blocked" ||
		run.state === "needs_input" ||
		run.state === "paused" ||
		run.state === "parked" ||
		run.state === "stalled" ||
		run.stalledSince
	) {
		return "blocked";
	}
	if (run.state === "finished") return run.outcome === "succeeded" ? "completed" : "stopped_without_report";
	return "running";
}

function signaturePayload(record: PiBotsHandoffRecord): Record<string, unknown> {
	if (record.signatureVersion === 1) {
		return {
			id: record.id,
			runId: record.runId,
			botId: record.botId,
			verdict: record.verdict,
			reviewedFiles: record.reviewedFiles,
		};
	}
	const { signed: _signed, signature: _signature, signatureKeyId: _keyId, ...payload } = record;
	return payload;
}

interface VerifiedReceiptResult {
	readonly handoff?: PiBotsHandoffRecord;
	readonly verification: ReceiptVerification;
	readonly isolated?: boolean;
}

async function readVerifiedReceipt(
	bots: BotHostRuntime,
	store: Awaited<ReturnType<BotHostRuntime["store"]>>,
	run: PiBotsRunRecord,
): Promise<VerifiedReceiptResult> {
	if (!run.handoffId) return { verification: "unverified" };
	const handoff = store.readHandoff(run.handoffId, bots.agentDir());
	if (handoff && isMarkedIsolated(handoff as unknown as Record<string, unknown>))
		return { verification: "unverified", isolated: true };
	if (
		!handoff ||
		handoff.runId !== run.runId ||
		handoff.id !== run.handoffId ||
		handoff.botId !== run.to ||
		(handoff.sessionId && handoff.sessionId !== run.sessionId) ||
		(handoff.dispatchId && handoff.dispatchId !== run.dispatchId)
	)
		return { verification: "unverified" };
	if (!handoff.signed) return { handoff, verification: "unverified" };
	if (!(await bots.signing.ready())) return { verification: "unverified" };
	return bots.signing.verifyPayload(signaturePayload(handoff), handoff.signature)
		? { handoff, verification: "signed" }
		: { verification: "unverified" };
}

function makeLifecycleEvent(run: PiBotsRunRecord, handoff?: PiBotsHandoffRecord): SessionEvent {
	const state = lifecycleState(run);
	const active = state === "running" || state === "blocked";
	const summary = safeText(handoff?.summary ?? run.summary);
	const blockingReason = safeText(handoff?.blockingReason);
	return {
		type: "subagent_lifecycle",
		runId: run.runId,
		dispatchId: run.dispatchId ?? "",
		parentSessionId: run.parentSessionId ?? "",
		childSessionId: run.sessionId,
		botName: run.to,
		lifecycleState: state,
		...(handoff?.verdict ? { verdict: handoff.verdict } : {}),
		...(run.outcome ? { outcome: run.outcome } : {}),
		revision: run.revision,
		resumable: active,
		...(run.sessionFile ? { sessionFile: run.sessionFile } : {}),
		...(run.handoffId ? { handoffId: run.handoffId } : {}),
		...(handoff?.artifacts
			? {
					artifacts: handoff.artifacts.slice(0, 20).map((item) => ({
						path: safeText(item.path, 500) ?? "",
						...(safeText(item.kind, 80) ? { kind: safeText(item.kind, 80) } : {}),
						...(safeText(item.summary, 240) ? { summary: safeText(item.summary, 240) } : {}),
					})),
				}
			: {}),
		...(handoff?.checksRun
			? {
					checksRun: handoff.checksRun.slice(0, 30).map((item) => ({
						name: safeText(item.name, 120) ?? "check",
						status: item.status,
						...(safeText(item.summary, 240) ? { summary: safeText(item.summary, 240) } : {}),
					})),
				}
			: {}),
		...(safeText(handoff?.reportPath, 500) ? { reportPath: safeText(handoff?.reportPath, 500) } : {}),
		...(blockingReason ? { needsInputReason: blockingReason } : {}),
		...(summary ? { summary } : {}),
	};
}

interface SeenRunProgress {
	readonly revision: number;
	readonly activitySeq: number;
	readonly lifecycleState: ReturnType<typeof lifecycleState>;
}

interface SettledWakeupState {
	readonly inFlight: Set<string>;
	readonly accepted: Set<string>;
	readonly hostManagedBatches: Set<string>;
}

function parseBatchSettledEvent(value: unknown) {
	if (!value || typeof value !== "object") return undefined;
	const r = value as Record<string, unknown>;
	const str = (k: string) => (typeof r[k] === "string" && r[k].trim() ? r[k].trim() : undefined);
	const [batchId, parentSessionId, key, summary] = [
		str("batchId"),
		str("parentSessionId"),
		str("key"),
		typeof r.summary === "string" && r.summary.trim() ? r.summary : undefined,
	];
	if (r.v !== 1 || !batchId || !parentSessionId || !key || !summary) return undefined;
	return {
		batchId,
		parentSessionId,
		key,
		summary,
		claim: typeof r.claim === "function" ? (r.claim as () => void) : undefined,
	};
}

function normalizeActivitySeq(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const SETTLED_STATES = new Set(["needs_input", "paused", "parked", "finished", "cancelled"]);

function isMatchingRunRecord(
	run: PiBotsRunRecord | undefined,
	event: RunEvent,
	settled: boolean,
): run is PiBotsRunRecord {
	return Boolean(
		run &&
			run.runId === event.runId &&
			run.dispatchId === event.dispatchId &&
			run.sessionId === event.sessionId &&
			run.revision === event.revision &&
			run.state === event.state &&
			(event.sessionFile === undefined || run.sessionFile === event.sessionFile) &&
			(!settled || SETTLED_STATES.has(run.state)),
	);
}

async function handleRunEvent(
	deps: LifecycleDeps,
	raw: unknown,
	settled: boolean,
	seenState: Map<string, SeenRunProgress>,
	settledState: SettledWakeupState,
): Promise<void> {
	const event = parseRunEvent(raw);
	if (!event || !deps.emitSessionEvent || !deps.registry) return;
	const store = await deps.bots.store();
	const run = store.readRunRecord(event.runId, deps.bots.agentDir());
	if (!isMatchingRunRecord(run, event, settled)) return;
	const caller = getChildEventCaller(raw);
	const parentId = run.parentSessionId;
	if (!parentId || (caller ? caller !== parentId : deps.boundSessionId?.() !== parentId)) return;
	const live = deps.registry.get(run.sessionId);
	if (
		live &&
		(live.sessionKind !== "subagent" || live.runId !== run.runId || live.parentSessionId !== parentId)
	)
		return;
	const verified = await readVerifiedReceipt(deps.bots, store, run);
	if (verified.isolated) return;
	const context = await resolveReceiptContext(deps.registry.get(parentId), run, deps.bots.agentDir(), store);
	if (!context) return;
	const activitySeq = normalizeActivitySeq(run.activitySeq);
	const nextLifecycle = lifecycleState(run);
	const latest = seenState.get(run.runId);
	const isNewer =
		!latest ||
		run.revision > latest.revision ||
		(run.revision === latest.revision &&
			(activitySeq > latest.activitySeq || nextLifecycle !== latest.lifecycleState));
	if (isNewer) {
		seenState.set(run.runId, { revision: run.revision, activitySeq, lifecycleState: nextLifecycle });
		if (seenState.get(run.runId)?.revision !== run.revision) return;
		const { handoff, verification } = verified;
		const snapshot = persistReceipt(context, run, handoff, verification, deps.bots.agentDir());
		const base = makeLifecycleEvent(run, handoff);
		const lifecycle = snapshot ? Object.assign(base, { receiptSnapshot: snapshot }) : base;
		deps.emitSessionEvent(parentId, lifecycle);
	}
	const runBatchId =
		typeof run.batchId === "string" && run.batchId.trim()
			? run.batchId.trim()
			: typeof run.batchRootRunId === "string" && run.batchRootRunId.trim()
				? run.batchRootRunId.trim()
				: undefined;
	if (runBatchId) settledState.hostManagedBatches.add(runBatchId);
	if (!settled) return notifyBatchProgress(deps, parentId, run);
	await dispatchSettledWakeup(deps, parentId, run, verified, settledState);
}

async function handleBatchSettledEvent(
	deps: LifecycleDeps,
	raw: unknown,
	settledState: SettledWakeupState,
): Promise<void> {
	const event = parseBatchSettledEvent(raw);
	if (!event) return;
	const caller = getChildEventCaller(raw);
	if (caller ? caller !== event.parentSessionId : deps.boundSessionId?.() !== event.parentSessionId) return;
	if (settledState.hostManagedBatches.has(event.batchId)) {
		event.claim?.();
		return;
	}
	if (!deps.wakeParentSession) return;
	if (settledState.accepted.has(event.key) || settledState.inFlight.has(event.key)) {
		event.claim?.();
		return;
	}
	event.claim?.();
	settledState.inFlight.add(event.key);
	try {
		const summary = safeText(event.summary, 4000) ?? event.summary.slice(0, 4000);
		const accepted = await deps.wakeParentSession(event.parentSessionId, event.key, summary);
		if (accepted) settledState.accepted.add(event.key);
	} finally {
		settledState.inFlight.delete(event.key);
	}
}

async function dispatchSettledWakeup(
	deps: LifecycleDeps,
	parentId: string,
	run: PiBotsRunRecord,
	verified: VerifiedReceiptResult,
	settledState: SettledWakeupState,
): Promise<void> {
	const key = `${run.runId}:${run.revision}`;
	if (settledState.accepted.has(key) || settledState.inFlight.has(key)) return;
	settledState.inFlight.add(key);
	try {
		const { handoff, verification } = verified;
		const summary = formatWakeupSummary(run, handoff, verification);
		const tier = resolveWakeupTrustTier(run, verification);
		const accepted = await wakeParentWithBatch(
			deps.wakeParentSession,
			parentId,
			key,
			summary,
			run,
			handoff,
			tier,
		);
		if (accepted) settledState.accepted.add(key);
		else
			log.warn("pi-bots parent wakeup not accepted", {
				runId: run.runId,
				revision: run.revision,
				parentSessionId: parentId,
				reason: deps.wakeParentSession ? "rejected_or_unavailable" : "missing_wake_handler",
			});
	} catch (error) {
		log.warn("pi-bots parent wakeup failed", {
			runId: run.runId,
			revision: run.revision,
			parentSessionId: parentId,
			reason: safeText(error instanceof Error ? error.message : String(error), 200) ?? "unknown_error",
		});
	} finally {
		settledState.inFlight.delete(key);
	}
}

/** Verify pi-bots event claims against the authoritative run store, then project and wake once. */
export function attachPiBotsRunLifecycle(bus: EventBus, deps: LifecycleDeps): () => void {
	const seenState = new Map<string, SeenRunProgress>();
	const settledState: SettledWakeupState = {
		inFlight: new Set<string>(),
		accepted: new Set<string>(),
		hostManagedBatches: new Set<string>(),
	};
	let attached = true;
	const handle = (raw: unknown, settled: boolean) => {
		void handleRunEvent(deps, raw, settled, seenState, settledState).catch((error: unknown) => {
			if (attached) log.error("pi-bots lifecycle event rejected", error);
		});
	};
	const offState = bus.on(PI_BOTS_EVENTS.runState, (raw) => handle(raw, false));
	const offSettled = bus.on(PI_BOTS_EVENTS.runSettled, (raw) => handle(raw, true));
	const offBatchSettled = bus.on(PI_BOTS_BATCH_SETTLED_TOPIC, (raw) => {
		void handleBatchSettledEvent(deps, raw, settledState).catch((error: unknown) => {
			if (attached) log.error("pi-bots batch.settled event rejected", error);
		});
	});
	return () => {
		attached = false;
		offState();
		offSettled();
		offBatchSettled();
		settledState.hostManagedBatches.clear();
	};
}
