import { statSync } from "node:fs";
import { join, parse } from "node:path";

/** Identity of an existing entry; `undefined` when nothing is there. */
export type CaseProbeStat = (path: string) => { dev: bigint | number; ino: bigint | number } | undefined;

const statEntry: CaseProbeStat = (path) => statSync(path, { bigint: true, throwIfNoEntry: false });
const MAX_CACHED_DIRS = 512;

/** Swap the case of ASCII letters only: every case-insensitive filesystem folds those, so the probe never misreads. */
const flipAscii = (name: string) =>
	name.replaceAll(/[A-Za-z]/g, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));

/**
 * Whether lookups along `path` may ignore letter case, judged from the filesystem itself rather than the
 * platform name (Linux can mount APFS/NTFS/CIFS or ext4 casefold directories). Each existing component with an
 * ASCII letter is looked up again with its case flipped: the same dev+inode means its parent directory folds case.
 * Answers true when any directory on the way folds, when no directory could be probed, or when a probe fails
 * (stricter for write guards). Verdicts are cached per directory; nothing is written to disk.
 */
export function createCaseFoldProbe(stat: CaseProbeStat = statEntry): (path: string) => boolean {
	const cache = new Map<string, boolean>();
	const dirFolds = (parent: string, name: string): boolean | "missing" => {
		const cached = cache.get(parent);
		if (cached !== undefined) return cached;
		let folds: boolean;
		try {
			const self = stat(join(parent, name));
			if (!self) return "missing";
			const other = stat(join(parent, flipAscii(name)));
			folds = Boolean(other && other.dev === self.dev && other.ino === self.ino);
		} catch {
			folds = true;
		}
		if (cache.size >= MAX_CACHED_DIRS) cache.clear();
		cache.set(parent, folds);
		return folds;
	};
	return (path) => {
		const { root } = parse(path);
		let parent = root;
		let probed = false;
		for (const name of path
			.slice(root.length)
			.split(/[\\/]+/)
			.filter(Boolean)) {
			if (/[A-Za-z]/.test(name)) {
				const verdict = dirFolds(parent, name);
				if (verdict === "missing") break;
				if (verdict) return true;
				probed = true;
			}
			parent = join(parent, name);
		}
		return !probed;
	};
}

export const pathFoldsCase = createCaseFoldProbe();

/** NFC always; lower-case only when the filesystem under `probePath` folds case. */
export function caseFolder(probePath: string, foldsCase: (path: string) => boolean = pathFoldsCase) {
	const lower = foldsCase(probePath);
	return (path: string) => (lower ? path.normalize("NFC").toLowerCase() : path.normalize("NFC"));
}
