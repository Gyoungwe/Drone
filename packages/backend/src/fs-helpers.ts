import { lstatSync, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";

/** Synchronous `lstat` returning `null` on `ENOENT` and rethrowing all other errors. */
export function lstatSyncOrNull(targetPath: string): Stats | null {
	try {
		return lstatSync(targetPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
		throw error;
	}
}

/** Async `lstat` returning `null` on `ENOENT` and rethrowing all other errors. */
export async function lstatOrNull(targetPath: string): Promise<Stats | null> {
	try {
		return await lstat(targetPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
		throw error;
	}
}
