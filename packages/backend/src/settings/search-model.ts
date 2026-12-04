import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const RESEARCH_KEY = "pi-research";
const MODEL_REF_RE = /^[^/\s]+\/\S+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Read `"pi-research".searchModel` from Pi's shared `<agentDir>/settings.json`. */
export async function readSearchModel(agentDir: string): Promise<string | null> {
	const path = join(agentDir, "settings.json");
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
		if (!isPlainObject(parsed)) return null;
		const section = parsed[RESEARCH_KEY];
		if (!isPlainObject(section)) return null;
		const value = typeof section.searchModel === "string" ? section.searchModel.trim() : "";
		return value || null;
	} catch {
		return null;
	}
}

/**
 * Update only `"pi-research".searchModel` in `<agentDir>/settings.json` (re-read before write,
 * atomic write + readback, refuses to overwrite corrupt settings.json). Passing `null` or empty
 * string removes `searchModel` so the research extension falls back to `deepseek/deepseek-flash`.
 */
export async function writeSearchModel(agentDir: string, modelRef: string | null): Promise<string | null> {
	const clean = modelRef?.trim() ?? "";
	if (clean && !MODEL_REF_RE.test(clean)) throw new Error("search model must be provider/model");
	const path = join(agentDir, "settings.json");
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
	const rawSection = existing[RESEARCH_KEY];
	if (rawSection !== undefined && !isPlainObject(rawSection)) {
		throw new Error(`Refusing to overwrite non-object "${RESEARCH_KEY}" section in settings.json`);
	}
	const prevSection = rawSection ? { ...rawSection } : {};
	if (clean) {
		prevSection.searchModel = clean;
		existing[RESEARCH_KEY] = prevSection;
	} else {
		delete prevSection.searchModel;
		if (Object.keys(prevSection).length > 0) existing[RESEARCH_KEY] = prevSection;
		else delete existing[RESEARCH_KEY];
	}
	const serialized = `${JSON.stringify(existing, null, 2)}\n`;
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, serialized, "utf8");
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
	const readback = await readFile(path, "utf8");
	if (readback !== serialized) throw new Error(`settings.json write did not read back: ${path}`);
	return clean || null;
}
