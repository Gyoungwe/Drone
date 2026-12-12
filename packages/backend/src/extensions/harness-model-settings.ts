import type { EventBus } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../log";

const log = createLogger("summary-settings");
export interface HostModelSettings {
	summaryModel?: string;
}
interface ModelSettingsRequest {
	v: 1;
	answer(settings: HostModelSettings): void;
}
const SUMMARY_CHANNEL = "pi-harness:summary-model/v1";
function isRequest(value: unknown): value is ModelSettingsRequest {
	const request = value as Partial<ModelSettingsRequest> | null;
	return typeof request === "object" && request?.v === 1 && typeof request.answer === "function";
}

/** Last settings read, shared by every session of one host so a new session starts from it, not `{}`. */
export interface HarnessSettingsLatest {
	value: HostModelSettings;
}

/**
 * Answers the harness on one session's own event bus. The harness asks synchronously during the emit, so
 * the answer is the last read (shared across the host's sessions; empty until the very
 * first read lands) and each request refreshes it for the next turn.
 */
export function answerHarnessModelSettings(
	bus: EventBus,
	read: () => Promise<HostModelSettings>,
	latest: HarnessSettingsLatest = { value: {} },
): void {
	const refresh = () =>
		void read().then(
			(value) => {
				latest.value = value;
			},
			(error: unknown) => log.warn("harness model settings not read", { error: String(error) }),
		);
	refresh();
	bus.on(SUMMARY_CHANNEL, (request) => {
		if (!isRequest(request)) return;
		request.answer(latest.value);
		refresh();
	});
}
