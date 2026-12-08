import type { EventBus } from "@earendil-works/pi-coding-agent";
import {
	type HostModelSettings,
	MODEL_SETTINGS_CHANNEL,
	type ModelSettingsRequest,
} from "@gyoungwe/drone-harness";
import type { LocalLayaEndpoint } from "../decisions/local-laya-bridge";
import { LOCAL_LAYA_PROVIDER, type LocalLayaRuntime } from "../decisions/local-laya-runtime";
import { createDecisionStore, JEV_MODEL_ALIAS, JEV_OFFICIAL_BASE_URL } from "../decisions/store";
import { createLogger } from "../log";

const log = createLogger("harness");

export { type HostModelSettings, MODEL_SETTINGS_CHANNEL as HARNESS_MODEL_SETTINGS_CHANNEL };

/** Pi's provider id for TypeSafe's hosted Jev (the decision model's `typesafe-system-one` API). */
const JEV_PROVIDER = "typesafe";

export interface HarnessModelSettingsOptions {
	readonly localLaya?: Pick<LocalLayaRuntime, "resolveActiveEndpoint">;
	readonly syncLocalLayaProvider?: (endpoint: LocalLayaEndpoint | null) => Promise<void> | void;
}

/**
 * The user's harness model settings: Jev via local Laya ONNX loopback or TypeSafe cloud when enabled
 * (keys never leave this object for a log), and the light summary model.
 */
export async function readHarnessModelSettings(
	agentDir: () => string,
	summaryModel: () => Promise<string | undefined>,
	options?: HarnessModelSettingsOptions,
): Promise<HostModelSettings> {
	const decisions = createDecisionStore(agentDir);
	const settings = await decisions.readSettings();
	const summary = await summaryModel();
	const pointFlags = {
		catalogClassify: settings.points.catalogClassify,
		turnRouting: settings.points.turnRouting,
		recallGate: settings.points.recallGate,
		recallRerank: settings.points.recallRerank,
		memoryWriteGate: settings.points.memoryWriteGate,
	};
	if (settings.engine === "laya-local") {
		const endpoint = settings.enabled ? ((await options?.localLaya?.resolveActiveEndpoint()) ?? null) : null;
		await options?.syncLocalLayaProvider?.(endpoint);
		return {
			...(endpoint
				? {
						jev: {
							model: `${LOCAL_LAYA_PROVIDER}/${endpoint.modelId}`,
							apiKey: endpoint.apiKey,
							...pointFlags,
							resolvedModel: endpoint.modelId,
						},
					}
				: {}),
			...(summary ? { summaryModel: summary } : {}),
		};
	}
	await options?.syncLocalLayaProvider?.(null);
	const apiKey = settings.enabled ? await decisions.readKey(JEV_OFFICIAL_BASE_URL) : undefined;
	const selected = settings.selectedModel?.trim();
	const activeModel = selected && selected.toLowerCase() !== JEV_MODEL_ALIAS ? selected : JEV_MODEL_ALIAS;
	const resolvedModel = activeModel !== JEV_MODEL_ALIAS ? activeModel : settings.resolvedModel;
	return {
		...(apiKey
			? {
					jev: {
						model: `${JEV_PROVIDER}/${activeModel}`,
						apiKey,
						...pointFlags,
						...(resolvedModel ? { resolvedModel } : {}),
					},
				}
			: {}),
		...(summary ? { summaryModel: summary } : {}),
	};
}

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
 * the answer is the last read (shared across the host's sessions; empty, i.e. Jev off, until the very
 * first read lands) and each request refreshes it for the next turn. Always answering keeps the harness
 * off Pi's own credentials inside Drone.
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
	bus.on(MODEL_SETTINGS_CHANNEL, (request) => {
		if (!isRequest(request)) return;
		request.answer(latest.value);
		refresh();
	});
}
