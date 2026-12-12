import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Strip single-line/block comments and trailing commas for forgiving JSONC parsing. */
function stripJsonC(raw: string): string {
	return raw
		.replaceAll(/^\s*\/\/.*$/gm, "")
		.replaceAll(/\/\*[\s\S]*?\*\//g, "")
		.replaceAll(/,\s*([}\]])/g, "$1");
}

/** Parse a JSON/JSONC object; returns null if invalid or not a plain object. */
function parseJsonObject(raw: string): Record<string, unknown> | null {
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

function uniqueTmpPath(filePath: string): string {
	return `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
}

/**
 * Synchronous atomic write: unique `<path>.<pid>.<rand>.tmp` created with `flag: "wx"`,
 * then renamed onto `filePath`; cleans up temp file on any error.
 */
export function atomicWriteFileSync(filePath: string, data: string, options?: { mode?: number }): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = uniqueTmpPath(filePath);
	try {
		writeFileSync(tmp, data, {
			encoding: "utf8",
			flag: "wx",
			...(options?.mode !== undefined ? { mode: options.mode } : {}),
		});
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

/**
 * Asynchronous atomic write with `pid + randomBytes + flag: "wx"`, Windows-safe backup/restore
 * fallback on EEXIST/EPERM rename, and guaranteed temp cleanup.
 */
export async function atomicWriteFile(
	filePath: string,
	data: string,
	options?: { mode?: number },
): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = uniqueTmpPath(filePath);
	try {
		await writeFile(tmp, data, {
			encoding: "utf8",
			flag: "wx",
			...(options?.mode !== undefined ? { mode: options.mode } : {}),
		});
		try {
			await rename(tmp, filePath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST" && code !== "EPERM") throw error;
			const backup = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.bak`;
			let backedUp = false;
			try {
				await rename(filePath, backup);
				backedUp = true;
				await rename(tmp, filePath);
				await rm(backup, { force: true }).catch(() => undefined);
			} catch (replaceError) {
				if (backedUp && existsSync(backup) && !existsSync(filePath)) {
					await rename(backup, filePath).catch(() => undefined);
				}
				throw replaceError;
			}
		}
	} finally {
		await rm(tmp, { force: true }).catch(() => undefined);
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
	atomicWriteFileSync(filePath, `${JSON.stringify(current, null, 2)}\n`);
}
