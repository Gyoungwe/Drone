import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export function canonicalizePath(targetPath: string): string {
	return (realpathSync.native ?? realpathSync)(resolve(targetPath));
}

export function isPathWithinRoot(
	root: string,
	target: string,
	strict = false,
	platform = process.platform,
): boolean {
	const fold = (path: string) =>
		platform === "win32" || platform === "darwin" ? path.normalize("NFC").toLowerCase() : path;
	const rel = relative(fold(root), fold(target));
	if (!rel) return !strict;
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
