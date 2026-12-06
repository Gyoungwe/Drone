import { join } from "node:path";
import {
	DEFAULT_DECISION_POINTS,
	type DecisionFallbackReason,
	type DecisionPointsConfig,
	SAFE_JEV_MODEL_RE,
} from "@drone/shared";
import { JsonStore } from "../json-store";
import { droneDir } from "../storage/drone-dir";
import type { DecisionUsage } from "./client";
import type { DecisionQuestionId, DecisionValue } from "./questions";

/** Fixed official TypeSafe System One endpoint, rolling alias, and real-time timeouts. */
export const JEV_OFFICIAL_BASE_URL = "https://api.typesafe.ai/v1/";
export const JEV_MODEL_ALIAS = "jev-latest";
export const JEV_DECISION_TIMEOUT_MS = 4500;
export const JEV_PROBE_TIMEOUT_MS = 6000;

/** Persisted decision-model settings in decision-model.json (endpoint and timeout are host-fixed). */
export interface StoredDecisionSettings {
	readonly enabled: boolean;
	readonly points: DecisionPointsConfig;
	readonly resolvedModel?: string;
	readonly selectedModel?: string;
	readonly availableModels?: readonly string[];
}

/** Off until the user turns it on and stores a key; all 3 research points default to on. */
export const DEFAULT_DECISION_SETTINGS: StoredDecisionSettings = {
	enabled: false,
	points: { ...DEFAULT_DECISION_POINTS },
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

function normalizePoints(raw: unknown): DecisionPointsConfig {
	const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
	return {
		catalogClassify: record?.catalogClassify !== false,
		turnRouting: record?.turnRouting !== false,
		routineScreening: record?.routineScreening !== false,
	};
}

function normalizeSelectedModel(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed || !SAFE_JEV_MODEL_RE.test(trimmed) || trimmed.toLowerCase() === JEV_MODEL_ALIAS) {
		return undefined;
	}
	return trimmed;
}

function normalizeAvailableModels(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Map<string, string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		const lower = trimmed.toLowerCase();
		if (!trimmed || !SAFE_JEV_MODEL_RE.test(trimmed) || lower === JEV_MODEL_ALIAS || seen.has(lower)) {
			continue;
		}
		seen.set(lower, trimmed);
	}
	return seen.size > 0 ? [...seen.values()] : undefined;
}

function normalizeSettings(raw: JsonObject): StoredDecisionSettings {
	const resolvedModel =
		typeof raw.resolvedModel === "string" && raw.resolvedModel.trim() ? raw.resolvedModel.trim() : undefined;
	const selectedModel = normalizeSelectedModel(raw.selectedModel);
	const availableModels = normalizeAvailableModels(raw.availableModels);
	return {
		enabled: raw.enabled === true,
		points: normalizePoints(raw.points),
		...(resolvedModel ? { resolvedModel } : {}),
		...(selectedModel ? { selectedModel } : {}),
		...(availableModels ? { availableModels } : {}),
	};
}

function serializeSettings(next: StoredDecisionSettings): JsonObject {
	const selectedModel = normalizeSelectedModel(next.selectedModel);
	const availableModels = normalizeAvailableModels(next.availableModels);
	return {
		enabled: next.enabled,
		points: normalizePoints(next.points),
		...(next.resolvedModel ? { resolvedModel: next.resolvedModel } : {}),
		...(selectedModel ? { selectedModel } : {}),
		...(availableModels ? { availableModels } : {}),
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
		writeSettings: (next: StoredDecisionSettings) => settings().write(serializeSettings(next)),
		updateSettings: async (
			mutator: (current: StoredDecisionSettings) => StoredDecisionSettings,
		): Promise<StoredDecisionSettings> => {
			const written = await settings().update((raw) => serializeSettings(mutator(normalizeSettings(raw))));
			return normalizeSettings(written);
		},
		/** The key is bound to the origin it was saved for (official TypeSafe endpoint by default). */
		readKey: async (baseUrl = JEV_OFFICIAL_BASE_URL): Promise<string | undefined> => {
			const entry = (await auth().read())[DECISION_KEY_SLOT] as
				| { key?: unknown; origin?: unknown }
				| undefined;
			const bound = entry?.origin === new URL(baseUrl).origin;
			return bound && typeof entry?.key === "string" && entry.key ? entry.key : undefined;
		},
		writeKey: (key: string, baseUrl = JEV_OFFICIAL_BASE_URL) =>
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
