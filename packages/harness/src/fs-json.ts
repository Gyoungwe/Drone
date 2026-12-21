import { readFileSync } from "node:fs";
import { parseJsonObject } from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "@gyoungwe/drone-contracts/atomic-write";

export { atomicWriteFile, atomicWriteFileSync } from "@gyoungwe/drone-contracts/atomic-write";

/** Read a JSON object file; returns undefined on ENOENT, null on parse/read error. */
export function readJsonObjectSync(filePath: string): Record<string, unknown> | undefined | null {
	try {
		return parseJsonObject(readFileSync(filePath, "utf8"));
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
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
