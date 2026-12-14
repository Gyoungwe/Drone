import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseJsonObject } from "@gyoungwe/drone-contracts";

const uniqueTmpPath = (filePath: string, ext = "tmp"): string =>
	`${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.${ext}`;

const exclusiveUtf8 = (mode?: number) =>
	mode !== undefined
		? { encoding: "utf8" as const, flag: "wx", mode }
		: { encoding: "utf8" as const, flag: "wx" };

/** Read a JSON object file; returns undefined on ENOENT, null on parse/read error. */
export function readJsonObjectSync(filePath: string): Record<string, unknown> | undefined | null {
	try {
		return parseJsonObject(readFileSync(filePath, "utf8"));
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
	}
}

/** Synchronous atomic write (`wx` temp file + rename + cleanup). */
export function atomicWriteFileSync(filePath: string, data: string, options?: { mode?: number }): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = uniqueTmpPath(filePath);
	try {
		writeFileSync(tmp, data, exclusiveUtf8(options?.mode));
		renameSync(tmp, filePath);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// best-effort temp cleanup
		}
		throw err;
	}
}

/** Asynchronous atomic write (`wx` temp file + Windows-safe replace + cleanup). */
export async function atomicWriteFile(
	filePath: string,
	data: string,
	options?: { mode?: number },
): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = uniqueTmpPath(filePath);
	try {
		await writeFile(tmp, data, exclusiveUtf8(options?.mode));
		try {
			await rename(tmp, filePath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST" && code !== "EPERM") throw error;
			const backup = uniqueTmpPath(filePath, "bak");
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

/** Atomic read-modify-write for a JSON object file; throws on corrupted existing JSON. */
export function updateJsonObjectAtomicSync(
	filePath: string,
	mutate: (current: Record<string, unknown>) => void,
): void {
	let current: Record<string, unknown>;
	try {
		const parsed = parseJsonObject(readFileSync(filePath, "utf8"));
		if (!parsed) throw new Error(`Corrupted JSON object in ${filePath}`);
		current = parsed;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") current = {};
		else throw err;
	}
	mutate(current);
	atomicWriteFileSync(filePath, `${JSON.stringify(current, null, 2)}\n`);
}
