import type { UiCustomizationUpdatedEvent } from "@gyoungwe/drone-contracts";

type UiCustomizationListener = (event: UiCustomizationUpdatedEvent) => void;

const listeners = new Set<UiCustomizationListener>();

/** Subscribe to UI customization refresh events emitted by deferred tools or host handlers. */
export function subscribeUiCustomizationUpdated(listener: UiCustomizationListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Broadcast a UI customization refresh event to all host subscribers. */
export function emitUiCustomizationUpdated(event: UiCustomizationUpdatedEvent): void {
	for (const listener of listeners) {
		try {
			listener(event);
		} catch {
			// Isolate individual subscriber failures.
		}
	}
}
