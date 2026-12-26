import type { EventBus } from "@earendil-works/pi-coding-agent";

export const RESEARCH_LEDGER_UPDATED_TOPIC = "pi-inquiry:research-ledger-updated/v1";

type LedgerUpdatedListener = (projectDir: string) => void;

const ledgerUpdatedListeners = new Set<LedgerUpdatedListener>();

/**
 * Subscribe to `pi-inquiry:research-ledger-updated/v1` notifications bridged from active session buses.
 */
export function subscribeResearchLedgerUpdated(listener: LedgerUpdatedListener): () => void {
	ledgerUpdatedListeners.add(listener);
	return () => {
		ledgerUpdatedListeners.delete(listener);
	};
}

/**
 * Bridge `pi-inquiry:research-ledger-updated/v1` from a session EventBus to host subscribers
 * (such as NSH `research_ledger_updated` event forwarding and cold-start watcher arming).
 */
export function bridgeResearchLedgerUpdated(bus: EventBus, fallbackCwd: string): () => void {
	return bus.on(RESEARCH_LEDGER_UPDATED_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as { v?: unknown; projectDir?: unknown };
		if (payload.v !== 1) return;
		const projectDir =
			typeof payload.projectDir === "string" && payload.projectDir.trim()
				? payload.projectDir.trim()
				: fallbackCwd;
		if (!projectDir) return;
		for (const listener of ledgerUpdatedListeners) {
			try {
				listener(projectDir);
			} catch {
				// Isolate individual subscriber failures.
			}
		}
	});
}
