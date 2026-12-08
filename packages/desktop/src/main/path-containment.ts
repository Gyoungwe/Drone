import { isAbsolute, relative, sep } from "node:path";

/**
 * Lexical path-containment check: returns `true` when `candidate` equals `root`
 * or resides strictly inside `root`. Callers enforcing symlink boundaries must
 * pass `realpath`-resolved paths.
 */
export function isInsideRoot(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
