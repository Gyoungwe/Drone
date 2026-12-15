import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SlashCommandInfo } from "@drone/shared";
import { droneDir } from "../storage/drone-dir";

interface CachedSlashCommands {
	readonly fingerprint: string;
	readonly commands: readonly SlashCommandInfo[];
}

interface InFlightSlashLoad {
	readonly generation: number;
	readonly fingerprint: string;
	readonly promise: Promise<SlashCommandInfo[]>;
}

const MAX_CACHED_CWDS = 32;

function statStamp(path: string): string {
	const st = statSync(path, { throwIfNoEntry: false });
	return st ? `${st.mtimeMs}:${st.size}` : "-";
}

function shallowDirStamp(dir: string, nestedFiles: readonly string[] = []): string {
	const root = statSync(dir, { throwIfNoEntry: false });
	if (!root?.isDirectory()) return "-";
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return `${root.mtimeMs}:err`;
	}
	const parts = [`${root.mtimeMs}:${entries.length}`];
	for (const name of entries) {
		const sub = join(dir, name);
		const nested = nestedFiles.map((file) => statStamp(join(sub, file))).join(":");
		parts.push(nested ? `${name}=${statStamp(sub)}:${nested}` : `${name}=${statStamp(sub)}`);
	}
	return parts.join(",");
}

export function computeSlashCommandFingerprint(agentDir: string, resolvedCwd: string): string {
	const privDir = droneDir(agentDir);
	const files = [
		join(agentDir, "settings.json"),
		join(agentDir, "trust.json"),
		join(agentDir, "mcp.json"),
		join(agentDir, "npm"),
		join(agentDir, "npm", "package.json"),
		join(privDir, "nsh", "disabled-extensions.json"),
		join(resolvedCwd, ".pi", "settings.json"),
		join(resolvedCwd, ".pi", "mcp.json"),
		join(resolvedCwd, ".mcp.json"),
	];
	const extensionDirs = [join(agentDir, "extensions"), join(resolvedCwd, ".pi", "extensions")];
	const promptDirs = [join(agentDir, "prompts"), join(resolvedCwd, ".pi", "prompts")];
	const skillDirs = [
		join(agentDir, "skills"),
		join(resolvedCwd, ".pi", "skills"),
		join(resolvedCwd, ".agents", "skills"),
	];
	return [
		...files.map(statStamp),
		...extensionDirs.map((dir) => shallowDirStamp(dir, ["index.ts", "index.js", "package.json"])),
		...promptDirs.map((dir) => shallowDirStamp(dir)),
		...skillDirs.map((dir) => shallowDirStamp(dir, ["SKILL.md"])),
	].join("|");
}

/**
 * Bounded LRU cache for `listSlashCommandsForCwd` keyed by `(agentDir, resolvedCwd)`,
 * validated by lightweight directory/file mtime fingerprints with in-flight coalescing.
 */
export class SlashCommandCwdCache {
	private readonly entries = new Map<string, CachedSlashCommands>();
	private readonly inFlight = new Map<string, InFlightSlashLoad>();
	private generation = 0;

	constructor(
		private readonly maxEntries = MAX_CACHED_CWDS,
		private readonly fingerprintFor: (
			agentDir: string,
			resolvedCwd: string,
		) => string = computeSlashCommandFingerprint,
	) {}

	private keyFor(agentDir: string, resolvedCwd: string): string {
		return `${agentDir}\0${resolvedCwd}`;
	}

	private touch(key: string, value: CachedSlashCommands): void {
		this.entries.delete(key);
		this.entries.set(key, value);
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	invalidate(cwd?: string): void {
		this.generation += 1;
		if (!cwd) {
			this.entries.clear();
			this.inFlight.clear();
			return;
		}
		const suffix = `\0${resolve(cwd)}`;
		for (const key of this.entries.keys()) {
			if (key.endsWith(suffix)) this.entries.delete(key);
		}
		for (const key of this.inFlight.keys()) {
			if (key.endsWith(suffix)) this.inFlight.delete(key);
		}
	}

	async getOrLoad(
		agentDir: string,
		cwd: string,
		loader: () => Promise<SlashCommandInfo[]>,
	): Promise<SlashCommandInfo[]> {
		const resolvedCwd = resolve(cwd);
		const key = this.keyFor(agentDir, resolvedCwd);
		const fingerprint = this.fingerprintFor(agentDir, resolvedCwd);
		const cached = this.entries.get(key);
		if (cached && cached.fingerprint === fingerprint) {
			this.touch(key, cached);
			return [...cached.commands];
		}

		const pending = this.inFlight.get(key);
		if (pending && pending.generation === this.generation && pending.fingerprint === fingerprint) {
			return [...(await pending.promise)];
		}

		const gen = this.generation;
		const promise = loader()
			.then((commands) => {
				if (this.generation === gen) {
					this.touch(key, { fingerprint, commands: [...commands] });
				}
				return commands;
			})
			.finally(() => {
				if (this.inFlight.get(key)?.promise === promise) {
					this.inFlight.delete(key);
				}
			});
		this.inFlight.set(key, { generation: gen, fingerprint, promise });
		return [...(await promise)];
	}
}
