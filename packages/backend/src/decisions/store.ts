import { join } from "node:path";
import type { DecisionFallbackReason, DecisionModelSettingsInput } from "@drone/shared";
import { JsonStore } from "../json-store";
import { droneDir } from "../storage/drone-dir";
import type { DecisionUsage } from "./client";
import type { DecisionQuestionId, DecisionValue } from "./questions";

/** Off until the user turns it on and stores a key; TypeSafe's hosted Jev by default. */
export const DEFAULT_DECISION_SETTINGS: DecisionModelSettingsInput = {
	enabled: false,
	baseUrl: "https://api.typesafe.ai/v1/",
	model: "jev-latest",
	timeoutMs: 1500,
};

/** Key slot in the existing credential store (auth.json, a 0600 plain file any local process can read). */
export const DECISION_KEY_SLOT = "drone-decision-model";
/** Newest records kept in the trail. */
export const DECISION_TRAIL_LIMIT = 500;

/** One judgment. Never holds the text that was sent, only its hash and length. */
export interface DecisionRecord {
	readonly t: string;
	readonly question: DecisionQuestionId;
	readonly source: "model" | "fallback";
	readonly reason?: DecisionFallbackReason;
	readonly status?: number;
	readonly verdicts: Readonly<Record<string, readonly [DecisionValue, number | null]>>;
	readonly latencyMs: number;
	readonly usage?: DecisionUsage;
	readonly sent: { readonly sha256: string; readonly chars: number };
	readonly dropped: number;
	readonly truncated: number;
	/** Scrubbed replacements by kind (see scrub.ts); counts only, never the text. */
	readonly scrubbed: Readonly<Record<string, number>>;
}

type JsonObject = Record<string, unknown>;

function normalizeSettings(raw: JsonObject): DecisionModelSettingsInput {
	const d = DEFAULT_DECISION_SETTINGS;
	const url =
		typeof raw.baseUrl === "string" && /^https?:\/\/\S+$/.test(raw.baseUrl) ? raw.baseUrl : d.baseUrl;
	const timeout = raw.timeoutMs;
	return {
		enabled: raw.enabled === true,
		baseUrl: url,
		model: typeof raw.model === "string" && raw.model.trim() ? raw.model : d.model,
		timeoutMs:
			typeof timeout === "number" && Number.isInteger(timeout) && timeout >= 100 && timeout <= 10_000
				? timeout
				: d.timeoutMs,
	};
}

/** Settings file, key slot and trail under one agent directory, resolved on every call. */
export function createDecisionStore(agentDir: () => string) {
	const settings = () =>
		new JsonStore<JsonObject>({
			path: join(droneDir(agentDir()), "decision-model.json"),
			storageId: "agent-decision-model",
			defaultValue: () => ({}),
		});
	const auth = () =>
		new JsonStore<JsonObject>({
			path: join(agentDir(), "auth.json"),
			storageId: "agent-auth",
			defaultValue: () => ({}),
			mode: 0o600,
		});
	const trail = () =>
		new JsonStore<DecisionRecord[]>({
			path: join(droneDir(agentDir()), "decision-trail.json"),
			storageId: "agent-decision-trail",
			defaultValue: () => [],
		});
	return {
		readSettings: async () => normalizeSettings(await settings().read()),
		writeSettings: (next: DecisionModelSettingsInput) => settings().write({ ...next }),
		/** The key is bound to the origin it was saved for: an address changed behind the user's back gets no key. */
		readKey: async (baseUrl: string): Promise<string | undefined> => {
			const entry = (await auth().read())[DECISION_KEY_SLOT] as
				| { key?: unknown; origin?: unknown }
				| undefined;
			const bound = entry?.origin === new URL(baseUrl).origin;
			return bound && typeof entry?.key === "string" && entry.key ? entry.key : undefined;
		},
		writeKey: (key: string, baseUrl: string) =>
			auth().update((draft) => {
				draft[DECISION_KEY_SLOT] = { type: "api_key", key, origin: new URL(baseUrl).origin };
			}),
		clearKey: () =>
			auth().update((draft) => {
				delete draft[DECISION_KEY_SLOT];
			}),
		append: (record: DecisionRecord) =>
			trail().update((records) => {
				records.push(record);
				records.splice(0, Math.max(0, records.length - DECISION_TRAIL_LIMIT));
			}),
		readTrail: () => trail().read(),
	};
}

export type DecisionStore = ReturnType<typeof createDecisionStore>;
