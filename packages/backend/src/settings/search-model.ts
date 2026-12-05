import { readAgentJsonModelField, writeAgentJsonModelField } from "./agent-json-field";

const RESEARCH_KEY = "pi-research";

/** Read `"pi-research".searchModel` from Pi's shared `<agentDir>/settings.json`. */
export function readSearchModel(agentDir: string): Promise<string | null> {
	return readAgentJsonModelField(agentDir, RESEARCH_KEY, "searchModel");
}

/**
 * Update only `"pi-research".searchModel` in `<agentDir>/settings.json` (re-read before write,
 * atomic write + readback, refuses to overwrite corrupt settings.json). Passing `null` or empty
 * string removes `searchModel` so the research extension falls back to `deepseek/deepseek-flash`.
 */
export function writeSearchModel(agentDir: string, modelRef: string | null): Promise<string | null> {
	return writeAgentJsonModelField(agentDir, RESEARCH_KEY, "searchModel", modelRef, "search model");
}
