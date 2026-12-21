import { join } from "node:path";
import { stripBom } from "@gyoungwe/drone-contracts";
import { JsonStore } from "../json-store";
import { droneDir } from "../storage/drone-dir";
import { readAgentJsonModelField } from "./agent-json-field";

const MODEL_REF_PATTERN = /^[^/\s]+\/\S+$/u;
const LEGACY_DRONE_KEY = "drone";

function parsePrefsObject(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(stripBom(raw));
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("model-prefs.json must contain a JSON object");
	}
	return parsed as Record<string, unknown>;
}

function prefsStore(agentDir: string): JsonStore<Record<string, unknown>> {
	return new JsonStore<Record<string, unknown>>({
		path: join(droneDir(agentDir), "model-prefs.json"),
		storageId: "agent-model-prefs",
		defaultValue: () => ({}),
		parse: parsePrefsObject,
	});
}

/**
 * Read Drone's literature translation model from `<agentDir>/drone/model-prefs.json`.
 * Falls back read-only to legacy `<agentDir>/settings.json` `"drone".translationModel`
 * only when `translationModel` has never been written to `model-prefs.json`.
 */
export async function readTranslationModel(agentDir: string): Promise<string | null> {
	const data = await prefsStore(agentDir).read();
	if (typeof data.translationModel === "string") {
		const trimmed = data.translationModel.trim();
		return trimmed || null;
	}
	if (data.translationModel === null) return null;
	return readAgentJsonModelField(agentDir, LEGACY_DRONE_KEY, "translationModel");
}

/**
 * Persist Drone's literature translation model ONLY in `<agentDir>/drone/model-prefs.json`
 * (never writes to Pi's shared `<agentDir>/settings.json`). Passing `null` or empty string
 * stores `translationModel: null` so legacy `settings.json` does not resurrect an old value.
 */
export async function writeTranslationModel(
	agentDir: string,
	modelRef: string | null,
): Promise<string | null> {
	const normalized = modelRef?.trim() || null;
	if (normalized && !MODEL_REF_PATTERN.test(normalized)) {
		throw new Error(`Invalid translation model reference "${normalized}"; expected provider/model`);
	}
	await prefsStore(agentDir).update((current) => ({
		...current,
		translationModel: normalized,
	}));
	return normalized;
}
