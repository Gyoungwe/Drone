import { CONTEXT_RECALL_CUSTOM_TYPE, decodeContextRecall, type SessionEvent } from "@drone/shared";
import {
	EVAP_BATCH_ENTRY,
	type EvapBatchInfo,
	HARNESS_CHECKPOINT_ENTRY,
	HARNESS_CONTRACT_ENTRY,
	HARNESS_GUARD_CUSTOM_TYPE,
	HARNESS_UNIT_ENTRY,
	TURN_META_ENTRY,
} from "@gyoungwe/drone-harness/extension";
import { createLogger } from "../log";
import type { SessionTraces } from "./traces";

const log = createLogger("harness-entry-bridge");

/**
 * Translates `entry_appended` custom entries written by `@gyoungwe/drone-harness`
 * into host `SessionTraces` custom records and derived `SessionEvent`s (`context_evaporated`).
 */
export function bridgeHarnessEntry(
	sessionId: string,
	event: SessionEvent,
	traces: SessionTraces,
	emitDerived: (sessionId: string, derived: SessionEvent) => void,
): void {
	if (event.type !== "entry_appended") return;
	const entry = event.entry as
		| { type?: unknown; customType?: unknown; data?: unknown; timestamp?: unknown }
		| undefined;
	if (entry?.type !== "custom" || typeof entry.customType !== "string") return;

	switch (entry.customType) {
		case HARNESS_CONTRACT_ENTRY:
			traces.recordCustom(sessionId, "harness_contract", entry.data);
			return;
		case HARNESS_CHECKPOINT_ENTRY:
			traces.recordCustom(sessionId, "harness_checkpoint", entry.data);
			return;
		case HARNESS_UNIT_ENTRY:
			traces.recordCustom(sessionId, "harness_unit", entry.data);
			return;
		case TURN_META_ENTRY:
			traces.recordCustom(sessionId, "turn_meta", entry.data);
			return;
		case HARNESS_GUARD_CUSTOM_TYPE:
			traces.recordCustom(sessionId, "harness_guard", entry.data);
			return;
		case CONTEXT_RECALL_CUSTOM_TYPE: {
			const recall = decodeContextRecall(entry.data);
			if (!recall) return;
			const parsed =
				typeof entry.timestamp === "string"
					? Date.parse(entry.timestamp)
					: typeof entry.timestamp === "number"
						? entry.timestamp
						: Number.NaN;
			const timestamp = Number.isFinite(parsed) ? parsed : Date.now();
			emitDerived(sessionId, { type: "context_recall", recall, timestamp });
			return;
		}
		case EVAP_BATCH_ENTRY: {
			const batch = entry.data as EvapBatchInfo | undefined;
			if (!batch || typeof batch !== "object") return;
			traces.recordCustom(sessionId, "evap_batch", batch);
			log.info("evap batch", {
				sessionId: sessionId.slice(0, 8),
				tier: batch.tier,
				usagePct: Math.round((batch.usagePct ?? 0) * 10) / 10,
				snipped: batch.snipped,
				pruned: batch.pruned,
				savedEstTokens: Math.round(batch.savedEstTokens ?? 0),
				wireEstTokens: Math.round(batch.wireEstTokens ?? 0),
				cacheHits: batch.cacheHits,
				mapSize: batch.mapSize,
			});
			const count = (batch.snipped ?? 0) + (batch.pruned ?? 0);
			if (count > 0) emitDerived(sessionId, { type: "context_evaporated", count });
			return;
		}
		default:
			return;
	}
}
