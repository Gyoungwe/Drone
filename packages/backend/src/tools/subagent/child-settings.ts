import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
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
	readonly canonicalCwd: string;
	readonly projectTrusted: boolean;
}

export interface ChildProjectTrust {
	readonly cwd: string;
	readonly trusted: boolean;
}

function canonicalizePath(targetPath: string): string {
	const resolved = resolve(targetPath);
	return typeof realpathSync.native === "function" ? realpathSync.native(resolved) : realpathSync(resolved);
}

function isPathWithinRoot(parentRoot: string, childPath: string): boolean {
	const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
	const normalizedParent = caseInsensitive ? parentRoot.toLowerCase() : parentRoot;
	const normalizedChild = caseInsensitive ? childPath.toLowerCase() : childPath;
	const rel = relative(normalizedParent, normalizedChild);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolve the child path once, enforce parent-root containment, and keep trust attached to the real path. */
export function resolveChildProjectTrust(input: {
	parentCwd: string;
	childCwd: string;
	isProjectTrusted: (cwd: string) => boolean;
}): ChildProjectTrust {
	if (!isAbsolute(input.parentCwd) || !isAbsolute(input.childCwd)) {
		throw new Error("child-cwd-invalid: parentCwd and childCwd must be absolute paths");
	}
	let parentCwd: string;
	let childCwd: string;
	try {
		parentCwd = canonicalizePath(input.parentCwd);
		childCwd = canonicalizePath(input.childCwd);
		if (!statSync(parentCwd).isDirectory() || !statSync(childCwd).isDirectory()) {
			throw new Error("child-cwd-invalid: parentCwd and childCwd must be existing directories");
		}
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("child-cwd-")) throw error;
		throw new Error(
			`child-cwd-invalid: unable to canonicalize path (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (!isPathWithinRoot(parentCwd, childCwd)) {
		throw new Error(
			`child-cwd-outside-parent: child cwd (${childCwd}) escapes parent project root (${parentCwd})`,
		);
	}
	try {
		const parentTrusted = input.isProjectTrusted(parentCwd);
		return {
			cwd: childCwd,
			trusted: parentCwd === childCwd ? parentTrusted : input.isProjectTrusted(childCwd),
		};
	} catch {
		return { cwd: childCwd, trusted: false };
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
	const projectExt = pickExtensionNamespaces(
		readSettingsFile(join(input.canonicalCwd, ".pi", "settings.json")),
	);
	return mergeExtensionNamespaces(globalExt, projectExt);
}

/** Creates a child bot's in-memory `SettingsManager` pre-populated with safe `pi-*` extension settings. */
export function createChildSettingsManager(input: ChildSettingsInput): SettingsManager {
	const extSettings = readChildExtensionSettings(input);
	return SettingsManager.inMemory(extSettings as Parameters<typeof SettingsManager.inMemory>[0]);
}
