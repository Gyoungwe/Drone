import { readAgentJsonModelField, writeAgentJsonModelField } from "./agent-json-field";

const DRONE_KEY = "drone";

/** Read `"drone".translationModel` from Pi's shared `<agentDir>/settings.json`. */
export function readTranslationModel(agentDir: string): Promise<string | null> {
	return readAgentJsonModelField(agentDir, DRONE_KEY, "translationModel");
}

/**
 * Update only `"drone".translationModel` in `<agentDir>/settings.json` (re-read before write,
 * atomic write + readback, refuses to overwrite corrupt settings.json). Passing `null` or empty
 * string removes `translationModel` so literature translation falls back to summary/primary model.
 */
export function writeTranslationModel(agentDir: string, modelRef: string | null): Promise<string | null> {
	return writeAgentJsonModelField(agentDir, DRONE_KEY, "translationModel", modelRef, "translation model");
}
