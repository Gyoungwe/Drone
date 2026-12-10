import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { SettingsManager } from "../../session-engine/sdk";

/**
 * Loader/discovery keys that MUST NEVER be inherited into a child bot's in-memory settings.
 * Child extension loading is strictly controlled by `childExtensionOptions`.
 */
const FORBIDDEN_KEYS = new Set(["packages", "extensions", "skills", "prompts", "promptTemplates", "themes"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readSettingsFile(filePath: string): Record<string, unknown> {
	if (!existsSync(filePath)) return {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		return isPlainObject(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function pickExtensionNamespaces(raw: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!key.startsWith("pi-") || FORBIDDEN_KEYS.has(key) || value === undefined) continue;
		out[key] = structuredClone(value);
	}
	return out;
}

function mergeExtensionNamespaces(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(override)) {
		const existing = merged[key];
		merged[key] = isPlainObject(existing) && isPlainObject(value) ? { ...existing, ...value } : value;
	}
	return merged;
}

export interface ChildSettingsInput {
	readonly agentDir: string;
	readonly cwd: string;
	readonly projectTrusted: boolean;
}

/** Re-resolve trust after canonicalizing a child cwd; only an identical real path inherits the parent bit. */
export function resolveChildProjectTrust(input: {
	parentCwd: string;
	childCwd: string;
	parentTrusted: boolean;
	isProjectTrusted: (cwd: string) => boolean;
}): boolean {
	if (!isAbsolute(input.parentCwd) || !isAbsolute(input.childCwd)) return false;
	try {
		const parentCwd = realpathSync(resolve(input.parentCwd));
		const childCwd = realpathSync(resolve(input.childCwd));
		return parentCwd === childCwd ? input.parentTrusted : input.isProjectTrusted(childCwd);
	} catch {
		// Trust lookup errors and missing paths must never inherit the parent trust bit.
		return false;
	}
}

/**
 * Reads extension configuration namespaces (`pi-*`, e.g. `pi-knowledge`, `pi-research`) from
 * `<agentDir>/settings.json` and, only when `projectTrusted === true`, merges `<cwd>/.pi/settings.json`.
 * Never forwards loader keys (`packages`/`extensions`/`skills`/`prompts`) and safely degrades to `{}`.
 */
export function readChildExtensionSettings(input: ChildSettingsInput): Record<string, unknown> {
	const globalExt = pickExtensionNamespaces(readSettingsFile(join(input.agentDir, "settings.json")));
	if (input.projectTrusted !== true) return globalExt;
	const projectExt = pickExtensionNamespaces(readSettingsFile(join(input.cwd, ".pi", "settings.json")));
	return mergeExtensionNamespaces(globalExt, projectExt);
}

/** Creates a child bot's in-memory `SettingsManager` pre-populated with safe `pi-*` extension settings. */
export function createChildSettingsManager(input: ChildSettingsInput): SettingsManager {
	const extSettings = readChildExtensionSettings(input);
	return SettingsManager.inMemory(extSettings as Parameters<typeof SettingsManager.inMemory>[0]);
}
