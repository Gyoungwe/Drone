import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { JsonStore, JsonStoreCorruptedError } from "../json-store";

const MODEL_REF_RE = /^[^/\s]+\/\S+$/;
const NON_OBJECT_ERROR = "Refusing to overwrite non-object settings.json";

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseSettingsObject(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/u, ""));
	if (!isPlainObject(parsed)) throw new Error(NON_OBJECT_ERROR);
	return parsed;
}

function settingsStore(agentDir: string): JsonStore<Record<string, unknown>> {
	return new JsonStore<Record<string, unknown>>({
		path: join(agentDir, "settings.json"),
		storageId: "agent-settings",
		defaultValue: () => ({}),
		parse: parseSettingsObject,
	});
}

/** Read a `provider/model` string field from `<agentDir>/settings.json` under `sectionKey.fieldKey`. */
export async function readAgentJsonModelField(
	agentDir: string,
	sectionKey: string,
	fieldKey: string,
): Promise<string | null> {
	try {
		const parsed = await settingsStore(agentDir).readStrict();
		const section = parsed[sectionKey];
		if (!isPlainObject(section)) return null;
		const value = typeof section[fieldKey] === "string" ? section[fieldKey].trim() : "";
		return value || null;
	} catch {
		return null;
	}
}

/**
 * Atomically update `sectionKey.fieldKey` in `<agentDir>/settings.json`:
 * validates `provider/model`, re-reads before write, refuses to overwrite corrupt JSON,
 * removes empty parent section when cleared, and verifies readback after write.
 */
export async function writeAgentJsonModelField(
	agentDir: string,
	sectionKey: string,
	fieldKey: string,
	modelRef: string | null,
	label: string,
): Promise<string | null> {
	const clean = modelRef?.trim() ?? "";
	if (clean && !MODEL_REF_RE.test(clean)) throw new Error(`${label} must be provider/model`);
	const path = join(agentDir, "settings.json");
	const store = settingsStore(agentDir);
	try {
		return await store.updateChecked(
			(draft) => {
				const existing: Record<string, unknown> = { ...draft };
				const rawSection = existing[sectionKey];
				if (rawSection !== undefined && !isPlainObject(rawSection)) {
					throw new Error(`Refusing to overwrite non-object "${sectionKey}" section in settings.json`);
				}
				const prevSection = rawSection ? { ...rawSection } : {};
				if (clean) {
					prevSection[fieldKey] = clean;
					existing[sectionKey] = prevSection;
				} else {
					delete prevSection[fieldKey];
					if (Object.keys(prevSection).length > 0) existing[sectionKey] = prevSection;
					else delete existing[sectionKey];
				}
				return existing;
			},
			{
				check: async () => undefined,
				readBack: async (written) => {
					const expected = `${JSON.stringify(written, null, 2)}\n`;
					const readback = await readFile(path, "utf8");
					if (readback !== expected) throw new Error(`settings.json write did not read back: ${path}`);
					return clean || null;
				},
			},
		);
	} catch (error) {
		if (error instanceof JsonStoreCorruptedError) {
			if (error.cause instanceof Error && error.cause.message === NON_OBJECT_ERROR) throw error.cause;
			const detail =
				error.cause instanceof Error ? error.cause.message : String(error.cause ?? error.message);
			throw new Error(`Refusing to overwrite corrupt settings.json: ${detail}`);
		}
		throw error;
	}
}
