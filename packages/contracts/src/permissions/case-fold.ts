import { opendirSync, statSync } from "node:fs";
import { join, parse } from "node:path";

/** Identity of an existing entry; `undefined` when nothing is there. */
export type CaseProbeStat = (path: string) => { dev: bigint | number; ino: bigint | number } | undefined;
/** Names inside a directory; may stop early, throws when the directory cannot be read. */
export type CaseProbeList = (dir: string) => Iterable<string>;

const statEntry: CaseProbeStat = (path) => statSync(path, { bigint: true, throwIfNoEntry: false });
function* listEntries(dir: string): Iterable<string> {
	const handle = opendirSync(dir);
	try {
		for (let entry = handle.readSync(); entry; entry = handle.readSync()) yield entry.name;
	} finally {
		handle.closeSync();
	}
}
const MAX_CACHED_DIRS = 512;
const HAS_LETTER = /[A-Za-z]/;

/** Swap the case of ASCII letters only: every case-insensitive filesystem folds those, so the probe never misreads. */
const flipAscii = (name: string) =>
	name.replaceAll(/[A-Za-z]/g, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));

/**
 * Whether lookups along `path` may ignore letter case, judged from the filesystem itself rather than the
 * platform name (Linux can mount APFS/NTFS/CIFS or ext4 casefold directories). A directory folds when an entry
 * with an ASCII letter, looked up again with its case flipped, has the same dev+inode. Every existing directory
 * on the way is judged, the deepest one included: when the next component does not exist yet, another entry of
 * that directory is probed instead. Answers true when any of them folds, when the deepest directory has nothing
 * to probe, or when a probe fails (stricter for write guards). Verdicts are cached per directory; nothing is
 * written to disk.
 */
export function createCaseFoldProbe(
	stat: CaseProbeStat = statEntry,
	list: CaseProbeList = listEntries,
): (path: string) => boolean {
	const cache = new Map<string, boolean>();
	const remember = (dir: string, folds: boolean) => {
		if (cache.size >= MAX_CACHED_DIRS) cache.clear();
		cache.set(dir, folds);
		return folds;
	};
	const flipMatches = (dir: string, name: string, self: NonNullable<ReturnType<CaseProbeStat>>) => {
		const other = stat(join(dir, flipAscii(name)));
		return Boolean(other && other.dev === self.dev && other.ino === self.ino);
	};
	/** The deepest existing directory: judged through any entry it has, strict when it has none. */
	const lastDirFolds = (dir: string): boolean => {
		const cached = cache.get(dir);
		if (cached !== undefined) return cached;
		for (const name of list(dir)) {
			const self = HAS_LETTER.test(name) ? stat(join(dir, name)) : undefined;
			if (self) return remember(dir, flipMatches(dir, name, self));
		}
		return true;
	};
	const walk = (path: string): boolean => {
		const { root } = parse(path);
		let dir = root;
		let judged = false;
		for (const name of path
			.slice(root.length)
			.split(/[\\/]+/)
			.filter(Boolean)) {
			const self = stat(join(dir, name));
			if (!self) return lastDirFolds(dir);
			if (!cache.has(dir) && HAS_LETTER.test(name)) remember(dir, flipMatches(dir, name, self));
			if (cache.get(dir)) return true;
			judged ||= cache.has(dir);
			dir = join(dir, name);
		}
		return !judged;
	};
	return (path) => {
		try {
			return walk(path);
		} catch {
			return true;
		}
	};
}

export const pathFoldsCase = createCaseFoldProbe();

/** NFC always; lower-case only when the filesystem under `probePath` folds case. */
export function caseFolder(probePath: string, foldsCase: (path: string) => boolean = pathFoldsCase) {
	const lower = foldsCase(probePath);
	return (path: string) => (lower ? path.normalize("NFC").toLowerCase() : path.normalize("NFC"));
}

/** NFC always; lower-case on case-insensitive platforms (darwin, win32). */
export function foldPath(targetPath: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "darwin" || platform === "win32"
		? targetPath.normalize("NFC").toLowerCase()
		: targetPath;
}
