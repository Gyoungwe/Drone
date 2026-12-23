import { lstatSync, realpathSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { insidePath } from "./package-allowlist";

/** Where a Settings MCP toggle may write: the user's agentDir or the project's own `.pi/`. */
export interface McpWriteRoots {
	agentDir: string;
	cwd: string;
}

function isSymlink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
		throw err;
	}
}

function realDir(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw err;
	}
}

/** Global writes: `<agentDir>/mcp.json` itself is a regular file whose directory really is agentDir. */
export function assertGlobalMcpWrite(target: string, roots: McpWriteRoots): void {
	if (isSymlink(target)) throw Error("Global MCP config must not be a symlink");
	if (isSymlink(roots.agentDir)) throw Error("Agent directory must not be a symlink");
	const targetDir = realDir(dirname(target));
	const agentReal = realDir(roots.agentDir);
	if (targetDir === undefined || agentReal === undefined) {
		if (resolve(dirname(target)) !== resolve(roots.agentDir)) {
			throw Error("Global MCP config must live in the agent directory");
		}
		return;
	}
	if (targetDir !== agentReal) throw Error("Global MCP config must live in the agent directory");
}

/**
 * Project writes: no symlink anywhere from `cwd` down to the target (`.pi` included), and the target's
 * directory, once it exists, resolves strictly inside the real project root and is not agentDir.
 */
export function assertProjectMcpWrite(target: string, roots: McpWriteRoots): void {
	const root = resolve(roots.cwd);
	const file = resolve(target);
	const rel = relative(root, file);
	if (!rel || rel.startsWith("..") || resolve(root, rel) !== file)
		throw Error("Project MCP config outside project");
	let cur = root;
	for (const part of rel.split(sep)) {
		cur = resolve(cur, part);
		if (isSymlink(cur)) throw Error("Project MCP config path must not contain symlinks");
	}
	const dir = realDir(dirname(file));
	if (dir === undefined) return;
	const realRoot = realpathSync(root);
	if (dir === realRoot || !insidePath(realRoot, dir)) throw Error("Project MCP config escapes the project");
	if (dir === realDir(roots.agentDir)) throw Error("Project MCP config must not target the agent directory");
}
