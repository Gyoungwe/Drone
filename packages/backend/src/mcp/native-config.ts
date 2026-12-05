import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LoadedMcpConfig, McpExposure, McpServerConfig, McpServerEntry } from "../session-engine/sdk";
import { mcpNamespaceKey } from "./policy-extension";

const OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);
const VALID_NAME = /^[A-Za-z0-9_-]+$/u;
const VALID_EXPOSURES = new Set<string>(["codemode", "deferred", "direct", "hidden"]);
const VALID_PROTOCOLS = new Set<string>(["2026-07-28", "auto"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normalizeExposure(value: unknown): unknown {
	return value === "codemode-deferred" ? "codemode" : value;
}

function setSafeExposure(target: Record<string, unknown>, key: string, value: unknown): void {
	if (FORBIDDEN_KEYS.has(key)) return;
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

function mergeSafeToolExposure(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(base)) setSafeExposure(merged, key, value);
	for (const [key, value] of Object.entries(override)) setSafeExposure(merged, key, value);
	return merged;
}

function normalizeToolExposure(raw: unknown): unknown {
	if (!isRecord(raw)) return raw;
	const next: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		setSafeExposure(next, key, normalizeExposure(value));
	}
	return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFile(path: string, errors: string[]): Record<string, unknown> | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
		if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
			errors.push(`${path}: expected an object with an "mcpServers" object`);
			return undefined;
		}
		return parsed;
	} catch (error) {
		errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

function applyBlockedToolExposure(raw: Record<string, unknown>): Record<string, unknown> {
	const blocked = [
		...(Array.isArray(raw.blockedTools) ? raw.blockedTools : []),
		...(Array.isArray(raw.excludeTools) ? raw.excludeTools : []),
	].filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	if (blocked.length === 0) return raw;
	const existing: Record<string, unknown> = {};
	if (isRecord(raw.toolExposure)) {
		for (const [key, value] of Object.entries(raw.toolExposure)) {
			setSafeExposure(existing, key, value);
		}
	}
	for (const pattern of blocked) {
		setSafeExposure(existing, pattern, "hidden");
	}
	return { ...raw, toolExposure: existing };
}

function normalizeServerEntry(
	raw: Record<string, unknown>,
	defaultExposure: McpExposure,
): Record<string, unknown> {
	const next: Record<string, unknown> = { ...raw };
	if (next.enabled === undefined && next.disabled === true) next.enabled = false;
	delete next.disabled;
	// Legacy pi-mcp-adapter transport hints are redundant when `command` or `url` is present.
	if (typeof next.url === "string" || typeof next.command === "string") {
		delete next.transport;
		delete next.httpTransport;
	}
	next.exposure = next.exposure === undefined ? defaultExposure : normalizeExposure(next.exposure);
	if (next.toolExposure !== undefined) next.toolExposure = normalizeToolExposure(next.toolExposure);
	return applyBlockedToolExposure(next);
}

function validateEntry(
	name: string,
	raw: Record<string, unknown>,
	scope: "global" | "project",
): McpServerConfig | string {
	if (!VALID_NAME.test(name)) return `server "${name}": invalid server name`;
	const hasCommand = typeof raw.command === "string" && raw.command.trim().length > 0;
	const hasUrl = typeof raw.url === "string" && raw.url.trim().length > 0;
	if (raw.type === "sse") return `server "${name}": legacy sse transport is not supported`;
	if (hasCommand === hasUrl) return `server "${name}": must specify exactly one of "command" or "url"`;
	if (
		raw.exposure !== undefined &&
		(typeof raw.exposure !== "string" || !VALID_EXPOSURES.has(raw.exposure))
	) {
		return `server "${name}": invalid exposure`;
	}
	if (raw.toolExposure !== undefined) {
		if (!isRecord(raw.toolExposure)) return `server "${name}": invalid toolExposure`;
		for (const [tool, value] of Object.entries(raw.toolExposure)) {
			if (FORBIDDEN_KEYS.has(tool) || typeof value !== "string" || !VALID_EXPOSURES.has(value)) {
				return `server "${name}": invalid toolExposure`;
			}
		}
	}
	if (
		raw.protocol !== undefined &&
		(typeof raw.protocol !== "string" || !VALID_PROTOCOLS.has(raw.protocol))
	) {
		return `server "${name}": invalid protocol`;
	}
	if (scope === "project" && hasUrl && raw.auth !== undefined) {
		return `server "${name}": auth is only allowed in the global mcp.json`;
	}
	return raw as unknown as McpServerConfig;
}

function isOverrideEntry(raw: Record<string, unknown>): boolean {
	return raw.command === undefined && raw.url === undefined && raw.type === undefined;
}

function collectUntrustedProjectServers(cwd: string): string[] {
	const path = join(cwd, ".pi", "mcp.json");
	if (!existsSync(path)) return [];
	const parsed = readJsonFile(path, []);
	const servers = parsed && isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
	return Object.entries(servers)
		.filter(([, value]) => isRecord(value) && !isOverrideEntry(value))
		.map(([name]) => name);
}

/**
 * Load Pi native `mcp.json` configuration (global `<agentDir>/mcp.json` + trusted project
 * `<cwd>/.pi/mcp.json`) with in-memory defaults (`exposure: "deferred"`) and safe read-only
 * normalization of legacy adapter fields (`disabled`, `excludeTools`, `blockedTools`).
 */
export function loadNativeMcpConfig(options: {
	agentDir: string;
	cwd: string;
	projectTrusted: boolean;
	defaultExposure?: McpExposure;
}): { loaded: LoadedMcpConfig; blockedProjectServers: string[] } {
	const defaultExposure = options.defaultExposure ?? "deferred";
	const servers = new Map<string, McpServerEntry>();
	const errors: string[] = [];
	let autoEnableCodemode: boolean | undefined;

	const readFile = (path: string, scope: "global" | "project") => {
		const parsed = readJsonFile(path, errors);
		if (!parsed) return;
		if (typeof parsed.autoEnableCodemode === "boolean") autoEnableCodemode = parsed.autoEnableCodemode;
		const map = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
		for (const [name, raw] of Object.entries(map)) {
			if (!isRecord(raw)) {
				errors.push(`${path}: server "${name}" must be an object`);
				continue;
			}
			if (scope === "project" && isOverrideEntry(raw)) {
				const base = servers.get(name);
				const normalizedOverride: Record<string, unknown> = { ...raw };
				if (normalizedOverride.enabled === undefined && normalizedOverride.disabled === true) {
					normalizedOverride.enabled = false;
				}
				delete normalizedOverride.disabled;
				if (normalizedOverride.exposure !== undefined) {
					normalizedOverride.exposure = normalizeExposure(normalizedOverride.exposure);
				}
				if (normalizedOverride.toolExposure !== undefined) {
					normalizedOverride.toolExposure = normalizeToolExposure(normalizedOverride.toolExposure);
				}
				const extra = Object.keys(normalizedOverride).filter((key) => !OVERRIDE_KEYS.has(key));
				if (!base) {
					errors.push(`${path}: server "${name}" needs "command" or "url", or a global server to override`);
				} else if (extra.length > 0) {
					errors.push(`${path}: server "${name}": an override can only set enabled, exposure, toolExposure`);
				} else {
					const baseConfig = base.config as unknown as Record<string, unknown>;
					const mergedRaw: Record<string, unknown> = { ...baseConfig, ...normalizedOverride };
					if (isRecord(baseConfig.toolExposure) && isRecord(normalizedOverride.toolExposure)) {
						mergedRaw.toolExposure = mergeSafeToolExposure(
							baseConfig.toolExposure,
							normalizedOverride.toolExposure,
						);
					}
					const merged = validateEntry(name, applyBlockedToolExposure(mergedRaw), scope);
					if (typeof merged === "string") errors.push(`${path}: ${merged}`);
					else servers.set(name, { ...base, config: merged, override: path });
				}
				continue;
			}
			const normalized = normalizeServerEntry(raw, defaultExposure);
			const validated = validateEntry(name, normalized, scope);
			if (typeof validated === "string") {
				errors.push(`${path}: ${validated}`);
				continue;
			}
			const clash = [...servers.keys()].find(
				(other) => other !== name && mcpNamespaceKey(other) === mcpNamespaceKey(name),
			);
			if (clash) {
				errors.push(`${path}: server "${name}" conflicts with "${clash}"`);
				continue;
			}
			servers.set(name, { name, config: validated, source: path, scope });
		}
	};

	readFile(join(options.agentDir, "mcp.json"), "global");
	const projectConfig = options.projectTrusted ? join(options.cwd, ".pi", "mcp.json") : undefined;
	if (projectConfig) readFile(projectConfig, "project");

	return {
		loaded: {
			servers: [...servers.values()],
			...(autoEnableCodemode === undefined ? {} : { autoEnableCodemode }),
			errors,
			...(projectConfig ? { projectConfig } : {}),
		},
		blockedProjectServers: options.projectTrusted ? [] : collectUntrustedProjectServers(options.cwd),
	};
}
