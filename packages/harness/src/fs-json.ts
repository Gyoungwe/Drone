import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Strip single-line/block comments and trailing commas for forgiving JSONC parsing. */
export function stripJsonC(raw: string): string {
	return raw
		.replace(/^\s*\/\/.*$/gm, "")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/,\s*([}\]])/g, "$1");
}

/** Parse a JSON/JSONC object; returns null if invalid or not a plain object. */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
	for (const candidate of [raw, stripJsonC(raw)]) {
		try {
			const parsed = JSON.parse(candidate) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
			return null;
		} catch {
			// try next candidate
		}
	}
	return null;
}

/** Read a JSON object file; returns undefined on ENOENT, null on parse/read error. */
export function readJsonObjectSync(filePath: string): Record<string, unknown> | undefined | null {
	try {
		return parseJsonObject(readFileSync(filePath, "utf8"));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return null;
	}
}

/**
 * Atomic read-modify-write for a JSON object file.
 * Throws if an existing file is corrupted so we never overwrite user data.
 */
export function updateJsonObjectAtomicSync(
	filePath: string,
	mutate: (current: Record<string, unknown>) => void,
): void {
	let current: Record<string, unknown>;
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = parseJsonObject(raw);
		if (!parsed) throw new Error(`Corrupted JSON object in ${filePath}`);
		current = parsed;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			current = {};
		} else {
			throw err;
		}
	}
	mutate(current);
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, "utf8");
		renameSync(tmp, filePath);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// best effort
		}
		throw err;
	}
}
