import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Optional classifier metadata from pi-fastbrain. No credential is needed on this bus. */
export const MODEL_SETTINGS_CHANNEL = "pi-fastbrain:classifier/v1";

/** A registered provider resolves its own credentials. */
export interface HostModelSettings {
	jev?: {
		model?: string;
		provider?: string;
		apiKey?: string;
		resolvedModel?: string;
		catalogClassify?: boolean;
		turnRouting?: boolean;
		recallGate?: boolean;
		recallRerank?: boolean;
		memoryWriteGate?: boolean;
	};
	/** Settings › Model providers › summary model, `provider/model`. */
	summaryModel?: string;
	jevThreshold?: number;
}

export interface ModelSettingsRequest {
	v: 1;
	answer(settings: HostModelSettings): void;
}

/** E1: Jev answers below this confidence fall back to the rule layer; configurable. */
export const DEFAULT_JEV_THRESHOLD = 0.6;
export const DEFAULT_JEV_MODEL = "typesafe/jev-latest";

export interface ModelRef {
	provider: string;
	model: string;
}

/** Settings for one rebuild or one turn. `jev.apiKey` undefined means "use Pi's credentials for the provider". */
export interface ModelSettings {
	jev?: ModelRef & {
		apiKey?: string;
		resolvedModel?: string;
		catalogClassify?: boolean;
		turnRouting?: boolean;
		recallGate?: boolean;
		recallRerank?: boolean;
		memoryWriteGate?: boolean;
	};
	summary?: ModelRef;
	threshold: number;
}

/** The plain-Pi side, read from `router.json`. */
export interface FileModelSettings {
	jevModel?: string;
	jevThreshold?: number;
	summaryModel?: string;
}

function parseModelRef(ref: string): ModelRef | undefined {
	const slash = ref.indexOf("/");
	return slash > 0 && slash < ref.length - 1
		? { provider: ref.slice(0, slash), model: ref.slice(slash + 1) }
		: undefined;
}

function isHostSettings(value: unknown): value is HostModelSettings {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	const jev = record.jev as Record<string, unknown> | undefined;
	return (
		(jev === undefined ||
			(typeof jev === "object" &&
				jev !== null &&
				(typeof jev.apiKey === "string" ||
					jev.provider === "laya-local" ||
					jev.provider === "pi-fastbrain") &&
				(jev.model === undefined || typeof jev.model === "string") &&
				(jev.resolvedModel === undefined || typeof jev.resolvedModel === "string") &&
				(jev.catalogClassify === undefined || typeof jev.catalogClassify === "boolean") &&
				(jev.turnRouting === undefined || typeof jev.turnRouting === "boolean") &&
				(jev.recallGate === undefined || typeof jev.recallGate === "boolean") &&
				(jev.recallRerank === undefined || typeof jev.recallRerank === "boolean") &&
				(jev.memoryWriteGate === undefined || typeof jev.memoryWriteGate === "boolean"))) &&
		(record.summaryModel === undefined || typeof record.summaryModel === "string") &&
		(record.jevThreshold === undefined || typeof record.jevThreshold === "number")
	);
}

function requestHostSettings(pi: ExtensionAPI): HostModelSettings | undefined {
	const answers: HostModelSettings[] = [];
	const open = { value: true };
	const request: ModelSettingsRequest = {
		v: 1,
		answer: (settings) => {
			if (!open.value)
				throw new Error(`${MODEL_SETTINGS_CHANNEL}: answer arrived after the request completed`);
			if (!isHostSettings(settings)) throw new Error(`${MODEL_SETTINGS_CHANNEL}: malformed settings`);
			answers.push(settings);
		},
	};
	pi.events.emit(MODEL_SETTINGS_CHANNEL, request);
	open.value = false;
	return answers.at(-1);
}

/** A host answer wins entirely (Drone keys never come from Pi's auth); otherwise `router.json` plus Pi auth. */
export function resolveModelSettings(pi: ExtensionAPI, file: FileModelSettings): ModelSettings {
	let summaryModel: string | undefined;
	pi.events.emit("pi-harness:summary-model/v1", {
		v: 1,
		answer: (settings: HostModelSettings) => {
			summaryModel = settings.summaryModel;
		},
	});
	const host = requestHostSettings(pi) ?? (summaryModel ? { summaryModel } : undefined);
	if (host) {
		const jevRef =
			host.jev?.provider && host.jev.model
				? { provider: host.jev.provider, model: host.jev.model }
				: host.jev?.apiKey
					? parseModelRef(host.jev.model ?? DEFAULT_JEV_MODEL)
					: undefined;
		const chosen = host.summaryModel ?? summaryModel ?? file.summaryModel;
		const summary = chosen ? parseModelRef(chosen) : undefined;
		return {
			jev:
				jevRef && host.jev
					? {
							...jevRef,
							...(host.jev.apiKey ? { apiKey: host.jev.apiKey } : {}),
							...(host.jev.resolvedModel ? { resolvedModel: host.jev.resolvedModel } : {}),
							...(host.jev.catalogClassify !== undefined
								? { catalogClassify: host.jev.catalogClassify }
								: {}),
							...(host.jev.turnRouting !== undefined ? { turnRouting: host.jev.turnRouting } : {}),
							...(host.jev.recallGate !== undefined ? { recallGate: host.jev.recallGate } : {}),
							...(host.jev.recallRerank !== undefined ? { recallRerank: host.jev.recallRerank } : {}),
							...(host.jev.memoryWriteGate !== undefined
								? { memoryWriteGate: host.jev.memoryWriteGate }
								: {}),
						}
					: undefined,
			summary,
			threshold: host.jevThreshold ?? file.jevThreshold ?? DEFAULT_JEV_THRESHOLD,
		};
	}
	return {
		jev: parseModelRef(file.jevModel ?? DEFAULT_JEV_MODEL),
		summary: file.summaryModel ? parseModelRef(file.summaryModel) : undefined,
		threshold: file.jevThreshold ?? DEFAULT_JEV_THRESHOLD,
	};
}
