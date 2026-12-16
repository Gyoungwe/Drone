import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const SETTINGS_KEY = "pi-core";
const GLOBAL_MEMORY_DIR_ENV = "PI_CORE_GLOBAL_MEMORY_DIR";

export interface GlobalMemoryDirOptions {
	readonly agentDir?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly home?: string;
	readonly settings?: unknown;
}

function trimmed(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** `~` expansion and absolute resolution; relative paths resolve against `home` (matching pi-core/node-runtime). */
export function expandMemoryPath(value: string, home = homedir()): string {
	const clean = value.trim();
	if (home) {
		if (clean === "~") return home;
		if (clean.startsWith("~/") || clean.startsWith("~\\")) return join(home, clean.slice(2));
	}
	return isAbsolute(clean) ? resolve(clean) : resolve(home, clean);
}

/** Resolve Pi's agent directory matching `resolvePiAgentDir` in `@gyoungwe/node-runtime/pi-settings`. */
export function resolvePiAgentDir(
	env: Readonly<Record<string, string | undefined>> = process.env,
	override?: string,
	home = homedir(),
): string {
	const configured = trimmed(override) ?? trimmed(env.PI_CODING_AGENT_DIR);
	if (!configured) return join(home, ".pi", "agent");
	if (home) {
		if (configured === "~") return home;
		if (configured.startsWith("~/") || configured.startsWith("~\\")) return join(home, configured.slice(2));
	}
	return resolve(configured);
}

function readConfiguredGlobalDir(settings: unknown): string | null {
	if (!settings || typeof settings !== "object") return null;
	const own = (settings as Record<string, unknown>)[SETTINGS_KEY];
	if (!own || typeof own !== "object") return null;
	return trimmed((own as Record<string, unknown>).globalMemoryDir);
}

function readSettingsFile(agentDir: string): unknown {
	try {
		return JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Single source of truth for resolving `pi-core`'s global memory directory on the Drone host.
 * Priority matches `pi-core/src/settings.ts` + `pi-core/src/memory/locations.ts`:
 *   1. `PI_CORE_GLOBAL_MEMORY_DIR` environment variable
 *   2. `<agentDir>/settings.json` -> `settings["pi-core"].globalMemoryDir`
 *   3. Default `<agentDir>/pi-core/memory`
 */
export function resolveGlobalMemoryDir(options: GlobalMemoryDirOptions = {}): string {
	const home = options.home ?? homedir();
	const env = options.env ?? process.env;
	const agentDir = resolvePiAgentDir(env, options.agentDir, home);
	const settings = options.settings !== undefined ? options.settings : readSettingsFile(agentDir);
	const configured = trimmed(env[GLOBAL_MEMORY_DIR_ENV]) ?? readConfiguredGlobalDir(settings);
	return configured ? expandMemoryPath(configured, home) : join(agentDir, "pi-core", "memory");
}
