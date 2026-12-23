import type { TaintTrustTier } from "@gyoungwe/drone-contracts/permissions";
import type {
	ChildBatchMemberRegistration,
	ChildBatchTerminalStatus,
	ChildBatchWakeupMeta,
} from "./child-batch-barrier";

export function mapRunToBatchStatus(state: string, outcome?: string): ChildBatchTerminalStatus {
	if (outcome === "cancelled" || state === "cancelled") return "aborted";
	if (outcome === "failed") return "failed";
	if (state === "needs_input") return "needs_input";
	if (outcome === "blocked" || state === "paused" || state === "parked" || state === "stalled") {
		return "blocked";
	}
	return "completed";
}

export interface BatchRunShape {
	readonly runId: string;
	readonly to?: string;
	readonly batchId?: string;
	readonly batchRootRunId?: string;
	readonly batchSize?: number;
	readonly state: string;
	readonly outcome?: string;
	readonly verdict?: string;
	readonly handoffId?: string;
	readonly tainted?: boolean;
	readonly trustTier?: TaintTrustTier;
}

export interface BatchHandoffShape {
	readonly id?: string;
	readonly verdict?: string;
	readonly reportPath?: string;
	readonly blockingReason?: string;
}

function resolveBatchId(run: BatchRunShape): string | undefined {
	const raw = typeof run.batchId === "string" && run.batchId.trim() ? run.batchId : run.batchRootRunId;
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

export function notifyBatchProgress(
	deps: {
		registerBatchMember?: (input: ChildBatchMemberRegistration) => void;
		recordBatchHeartbeat?: (runId: string) => void;
	},
	parentSessionId: string,
	run: BatchRunShape,
): void {
	const batchId = resolveBatchId(run);
	if (!batchId) return;
	deps.registerBatchMember?.({
		parentSessionId,
		batchId,
		runId: run.runId,
		botName: run.to,
		expectedCount: run.batchSize,
	});
	deps.recordBatchHeartbeat?.(run.runId);
}

export async function wakeParentWithBatch(
	wakeParentSession:
		| ((
				sessionId: string,
				key: string,
				summary: string,
				batchMeta?: ChildBatchWakeupMeta,
		  ) => Promise<boolean>)
		| undefined,
	parentId: string,
	key: string,
	summary: string,
	run: BatchRunShape,
	handoff?: BatchHandoffShape,
	trustTier?: TaintTrustTier,
): Promise<boolean> {
	if (!wakeParentSession) return false;
	const batchId = resolveBatchId(run);
	const effectiveTier = trustTier ?? run.trustTier;
	return await wakeParentSession(parentId, key, summary, {
		...(batchId ? { batchId } : {}),
		runId: run.runId,
		botName: run.to,
		...(batchId ? { expectedCount: run.batchSize } : {}),
		status: mapRunToBatchStatus(run.state, run.outcome),
		outcome: run.outcome ?? "stopped_without_report",
		verdict: handoff?.verdict ?? run.verdict,
		handoffId: run.handoffId ?? handoff?.id,
		reportPath: handoff?.reportPath,
		needsInputReason: handoff?.blockingReason,
		tainted: run.tainted === true || (effectiveTier !== undefined && effectiveTier !== "internal"),
		...(effectiveTier ? { trustTier: effectiveTier } : {}),
	});
}
