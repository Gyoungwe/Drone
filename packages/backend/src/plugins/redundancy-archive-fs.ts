import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { copyFile, mkdir, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { assertNoSymlinkAncestors } from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";

const SAFE_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const fail = (c: string, m: string): never => {
	throw new NshHostError(c, m);
};
export const realNative = (p: string): Promise<string> =>
	Promise.resolve((realpathSync.native ?? realpathSync)(p));

export async function assertRealpathUnder(target: string, root: string): Promise<string> {
	await Promise.all([assertNoSymlinkAncestors(root), assertNoSymlinkAncestors(target)]);
	const [rr, rt] = await Promise.all([realNative(root), realNative(target)]);
	const rel = relative(rr, rt);
	return !rel || rel.startsWith("..") || isAbsolute(rel) ? fail("INVALID_PATH", `Escapes: ${target}`) : rt;
}

export function readRegularNoFollow(filePath: string): Buffer {
	const fd = openSync(filePath, SAFE_READ_FLAGS);
	try {
		if (!fstatSync(fd).isFile()) fail("INVALID_PATH", `Refused non-regular file: ${filePath}`);
		return readFileSync(fd);
	} finally {
		closeSync(fd);
	}
}

export function dirSha256(dir: string): string {
	const h = createHash("sha256");
	for (const r of readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()) {
		const [full, norm, st] = [join(dir, r), r.replaceAll("\\", "/"), lstatSync(join(dir, r))];
		if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()))
			fail("INVALID_PATH", `Refused unsafe entry: ${norm}`);
		if (st.isFile() && st.nlink > 1) fail("INVALID_PATH", `Refused hardlink entry: ${norm}`);
		h.update(st.isDirectory() ? `D:${norm}\n` : `F:${norm}:${st.size}\n`);
		if (st.isFile()) h.update(readRegularNoFollow(full));
	}
	return h.digest("hex");
}

async function copyTreeNoFollow(src: string, dest: string): Promise<void> {
	await mkdir(dest, { recursive: true, mode: 0o700 });
	for (const n of readdirSync(src)) {
		const [s, d, st] = [join(src, n), join(dest, n), lstatSync(join(src, n))];
		if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile()))
			fail("INVALID_PATH", `Refused unsafe entry: ${n}`);
		await (st.isDirectory() ? copyTreeNoFollow(s, d) : copyFile(s, d, constants.COPYFILE_EXCL));
	}
}

export async function removeTreeNoFollow(dir: string): Promise<void> {
	const rootSt = stat(dir);
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return;
	for (const n of readdirSync(dir)) {
		const [p, st] = [join(dir, n), lstatSync(join(dir, n))];
		if (st.isSymbolicLink() || !st.isDirectory()) await unlink(p);
		else await removeTreeNoFollow(p);
	}
	await rmdir(dir);
}

export type MoveDirFn = (
	src: string,
	dest: string,
	onDestCommitted?: () => void,
	onVerifiedDest?: () => void,
) => Promise<{ readonly crossDevicePartialCleanupError?: unknown }>;

export const moveDir: MoveDirFn = async (src, dest, onDestCommitted, onVerifiedDest) => {
	await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
	try {
		await rename(src, dest);
		onDestCommitted?.();
		onVerifiedDest?.();
		return {};
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "EXDEV") throw e;
		const expectedHash = dirSha256(src);
		try {
			await copyTreeNoFollow(src, dest);
			if (dirSha256(dest) !== expectedHash) fail("INTEGRITY_MISMATCH", "Cross-device copy checksum mismatch");
		} catch (copyErr) {
			await removeTreeNoFollow(dest).catch(() => undefined);
			throw copyErr;
		}
		// Destination copy is SHA-256 verified: record it before removing source so a half-delete never loses manifest tracking.
		onDestCommitted?.();
		onVerifiedDest?.();
		try {
			await removeTreeNoFollow(src);
			return {};
		} catch (cleanupErr) {
			return { crossDevicePartialCleanupError: cleanupErr };
		}
	}
};

export async function reserveUniqueArchiveDir(
	archRoot: string,
	timestamp: string,
): Promise<{ archiveId: string; archiveDir: string }> {
	const base = `dedup-${timestamp.replaceAll(/[-:]/gu, "").replace("T", "-").slice(0, 15)}`;
	for (let attempt = 0; attempt < 16; attempt += 1) {
		const archiveId = attempt === 0 ? base : `${base}-${randomBytes(4).toString("hex")}`;
		const archiveDir = join(archRoot, archiveId);
		try {
			await mkdir(archiveDir, { mode: 0o700 });
			return { archiveId, archiveDir };
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
			throw err;
		}
	}
	return fail("IO_ERROR", "Unable to reserve unique archive directory");
}
