import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { atomicWriteFile } from "../atomic-write";

const MODEL_REF_RE = /^[^/\s]+\/\S+$/;
const writeQueues = new Map<string, Promise<void>>();

function serializePathWrite<T>(path: string, work: () => Promise<T>): Promise<T> {
	const key = resolve(path);
	const prev = writeQueues.get(key) ?? Promise.resolve();
	const next = prev.then(work, work);
	const tail = next.then(
		() => undefined,
		() => undefined,
	);
	writeQueues.set(key, tail);
	void tail.finally(() => {
		if (writeQueues.get(key) === tail) writeQueues.delete(key);
	});
	return next;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Read a `provider/model` string field from `<agentDir>/settings.json` under `sectionKey.fieldKey`. */
export async function readAgentJsonModelField(
	agentDir: string,
	sectionKey: string,
	fieldKey: string,
): Promise<string | null> {
	const path = join(agentDir, "settings.json");
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
		if (!isPlainObject(parsed)) return null;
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
	return serializePathWrite(path, async () => {
		let existing: Record<string, unknown> = {};
		if (existsSync(path)) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(await readFile(path, "utf8"));
			} catch (error) {
				throw new Error(
					`Refusing to overwrite corrupt settings.json: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (!isPlainObject(parsed)) throw new Error("Refusing to overwrite non-object settings.json");
			existing = { ...parsed };
		}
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
		const serialized = `${JSON.stringify(existing, null, 2)}\n`;
		await atomicWriteFile(path, serialized);
		const readback = await readFile(path, "utf8");
		if (readback !== serialized) throw new Error(`settings.json write did not read back: ${path}`);
		return clean || null;
	});
}
