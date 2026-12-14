import { type Stats, unwatchFile, watchFile } from "node:fs";
import { join } from "node:path";

/** The two `node:fs` polling calls the router uses; injected so tests can see exactly what is watched. */
export interface PollWatcher {
	watchFile(
		path: string,
		options: { interval: number; persistent: boolean },
		listener: (current: Stats, previous: Stats) => void,
	): void;
	unwatchFile(path: string, listener: (current: Stats, previous: Stats) => void): void;
}

export const nodePollWatcher: PollWatcher = { watchFile, unwatchFile };

/**
 * Places a new skill, MCP server or package shows up. Each is polled on its own: a skill directory's mtime
 * changes when a child is added or removed, so nothing needs a recursive watch.
 */
export function watchedPaths(agentDir: string, cwd: string, homeDir: string): string[] {
	return [
		join(agentDir, "skills"),
		join(homeDir, ".agents"),
		join(homeDir, ".agents", "skills"),
		join(agentDir, "mcp.json"),
		join(agentDir, "settings.json"),
		join(cwd, ".pi"),
		join(cwd, ".pi", "mcp.json"),
		join(cwd, ".pi", "skills"),
		join(cwd, ".agents"),
		join(cwd, ".agents", "skills"),
	];
}

/** Polls every path with `fs.watchFile` (non-recursive, non-persistent); returns the stop function. */
export function startPolling(
	paths: readonly string[],
	interval: number,
	watcher: PollWatcher,
	onChange: (path: string) => void,
): () => void {
	const listeners = paths.map((path) => {
		const listener = (current: Stats, previous: Stats) => {
			if (current.mtimeMs !== previous.mtimeMs || current.ino !== previous.ino) onChange(path);
		};
		watcher.watchFile(path, { interval, persistent: false }, listener);
		return { path, listener };
	});
	return () => {
		for (const { path, listener } of listeners) watcher.unwatchFile(path, listener);
	};
}
