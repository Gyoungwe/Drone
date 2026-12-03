import type { EventBus } from "@earendil-works/pi-coding-agent";
import { createDecisionStore } from "../decisions/store";
import { createLogger } from "../log";

const log = createLogger("harness");

/**
 * The harness's versioned model-settings request (`MODEL_SETTINGS_CHANNEL` in packages/harness/src/models/
 * settings.ts, which owns the contract). The host only answers; a contract test checks both sides agree.
 */
export const HARNESS_MODEL_SETTINGS_CHANNEL = "drone:harness/model-settings/v1";

export interface HostModelSettings {
	jev?: { model?: string; apiKey: string };
	summaryModel?: string;
}

interface ModelSettingsRequest {
	v: 1;
	answer(settings: HostModelSettings): void;
}

/** Pi's provider id for TypeSafe's hosted Jev (the decision model's `typesafe-system-one` API). */
const JEV_PROVIDER = "typesafe";

/**
 * The user's harness model settings: Jev only when the decision model is on and its key is stored for the
 * configured origin (the key never leaves this object for a log), and the light summary model.
 */
export async function readHarnessModelSettings(
	agentDir: () => string,
	summaryModel: () => Promise<string | undefined>,
): Promise<HostModelSettings> {
	const decisions = createDecisionStore(agentDir);
	const settings = await decisions.readSettings();
	const apiKey = settings.enabled ? await decisions.readKey(settings.baseUrl) : undefined;
	const summary = await summaryModel();
	return {
		...(apiKey ? { jev: { model: `${JEV_PROVIDER}/${settings.model}`, apiKey } } : {}),
		...(summary ? { summaryModel: summary } : {}),
	};
}

function isRequest(value: unknown): value is ModelSettingsRequest {
	const request = value as Partial<ModelSettingsRequest> | null;
	return typeof request === "object" && request?.v === 1 && typeof request.answer === "function";
}

/**
 * Answers the harness on one session's own event bus. The harness asks synchronously during the emit, so
 * the answer is the last read (empty, i.e. Jev off, until the first read lands) and each request refreshes
 * it for the next turn. Always answering keeps the harness off Pi's own credentials inside Drone.
 */
export function answerHarnessModelSettings(bus: EventBus, read: () => Promise<HostModelSettings>): void {
	const latest: { value: HostModelSettings } = { value: {} };
	const refresh = () =>
		void read().then(
			(value) => {
				latest.value = value;
			},
			(error: unknown) => log.warn("harness model settings not read", { error: String(error) }),
		);
	refresh();
	bus.on(HARNESS_MODEL_SETTINGS_CHANNEL, (request) => {
		if (!isRequest(request)) return;
		request.answer(latest.value);
		refresh();
	});
}
