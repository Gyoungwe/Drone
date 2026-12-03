import { createHash, randomUUID } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";

/**
 * K5 for Drone-owned memory files: a delete moves the entry into a recoverable trash slot, and an
 * overwrite first keeps a read-back-verified backup, then replaces atomically and verifies the new hash.
 * This covers only files Drone itself writes; extensions keep their own file handling.
 */
export const MEMORY_TRASH_DIR = ".trash";

export interface MemoryTrashRecord {
	operationId: string;
	action: "delete" | "overwrite";
	originalPath: string;
	/** Where the old content now lives; restoring copies it back to `originalPath`. */
	keptPath: string;
	sha256: string;
	at: string;
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** The real path of an entry that must sit directly inside the real memory directory. */
function confinedPath(dir: string, file: string): string {
	const path = realpathSync(join(dir, file));
	const rel = relative(realpathSync(dir), path);
	if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\"))
		throw new Error(`memory file escapes its directory: ${file}`);
	return path;
}

/** `<dir>/.trash/<operation>/`; the trash directory itself must be a real directory inside `dir`. */
function trashSlot(dir: string, operationId: string): string {
	const trash = join(dir, MEMORY_TRASH_DIR);
	mkdirSync(trash, { recursive: true });
	if (
		lstatSync(trash).isSymbolicLink() ||
		relative(realpathSync(dir), realpathSync(trash)) !== MEMORY_TRASH_DIR
	)
		throw new Error(`memory trash escapes its directory: ${trash}`);
	const slot = join(trash, operationId);
	mkdirSync(slot, { recursive: true });
	return slot;
}

function keep(
	dir: string,
	file: string,
	action: MemoryTrashRecord["action"],
	operationId: string,
): MemoryTrashRecord {
	const originalPath = confinedPath(dir, file);
	const hash = sha256(readFileSync(originalPath));
	const slot = trashSlot(dir, operationId);
	const keptPath = join(slot, basename(originalPath));
	if (action === "delete") renameSync(originalPath, keptPath);
	else copyFileSync(originalPath, keptPath);
	if (sha256(readFileSync(keptPath)) !== hash) throw new Error(`memory backup did not read back: ${file}`);
	const record = { operationId, action, originalPath, keptPath, sha256: hash, at: new Date().toISOString() };
	writeFileSync(join(slot, "record.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
	return record;
}

/** Delete an entry recoverably: it moves into `<dir>/.trash/<operation>/` with its record. */
export function trashMemoryFile(
	dir: string,
	file: string,
	operationId: string = randomUUID(),
): MemoryTrashRecord {
	return keep(dir, file, "delete", operationId);
}

/**
 * Write an entry. Existing content is backed up first; the new text goes through a temp file in the
 * same directory and is read back before success is reported.
 */
export function writeMemoryFileSafely(
	dir: string,
	file: string,
	text: string,
	operationId: string = randomUUID(),
): MemoryTrashRecord | undefined {
	const target = join(dir, file);
	const backup = existsSync(target) ? keep(dir, file, "overwrite", operationId) : undefined;
	const tmp = `${target}.${process.pid}.${operationId}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, target);
	if (sha256(readFileSync(target)) !== sha256(text))
		throw new Error(`memory write did not read back: ${file}`);
	return backup;
}
