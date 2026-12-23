import type { mcpSettings } from "../../session-engine/mcp-settings";
import { type IntegrationToggleEntry, NshHostError } from "../types";
import { isBlockedEnvKey, isBlockedMcpHost, isPrototypeKey } from "./settings-guards";

const MCP_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const UNSAFE_COMMAND_RE = /[;|&$`<>'"!?*]/;
const COMMAND_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_KEY_RE = /^[A-Za-z0-9-]{1,128}$/;
const ALLOWED_EXPOSURES = new Set(["deferred", "codemode", "hidden", "direct"]);
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;

export type McpExposure = "deferred" | "codemode" | "hidden" | "direct";

export interface McpSecretFieldSummary {
	readonly key: string;
	readonly isSet: boolean;
}

export interface McpServerView extends IntegrationToggleEntry {
	readonly scope?: "global" | "project";
	readonly overriddenByProject?: boolean;
	readonly configPath?: string;
	readonly headers?: readonly McpSecretFieldSummary[];
	readonly envKeys?: readonly McpSecretFieldSummary[];
	readonly cwd?: string;
	readonly timeout?: number;
	readonly description?: string;
}

export interface McpServerInput {
	name?: unknown;
	transport?: unknown;
	url?: unknown;
	command?: unknown;
	args?: unknown;
	env?: unknown;
	headers?: unknown;
	cwd?: unknown;
	timeout?: unknown;
	description?: unknown;
	exposure?: unknown;
	enabled?: unknown;
	scope?: unknown;
	projectCwd?: unknown;
}

export function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

export function validateMcpName(rawName: unknown): string {
	const name = typeof rawName === "string" ? rawName.trim() : "";
	if (!MCP_NAME_RE.test(name) || isPrototypeKey(name)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP server name");
	}
	return name;
}

/** Strict loopback check: only canonical 127.0.0.1, localhost, and [::1] (blocks LAN/metadata/0.0.0.0/obfuscated forms). */
export function isLoopbackMcpHost(rawHostname: string): boolean {
	const host = rawHostname.trim().toLowerCase();
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
}

function rawAuthorityHost(trimmedUrl: string): string {
	const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(trimmedUrl);
	const authority = match?.[1] ?? "";
	if (authority.startsWith("[")) {
		const end = authority.indexOf("]");
		return end >= 0 ? authority.slice(0, end + 1) : "";
	}
	const colon = authority.indexOf(":");
	return colon >= 0 ? authority.slice(0, colon) : authority;
}

/**
 * Validate MCP HTTP endpoint:
 * - Remote servers must use HTTPS and pass SSRF host filtering (blocks 169.254.*, 10.*, LAN, metadata).
 * - Controlled local loopback servers (`127.0.0.1`, `localhost`, `[::1]`) may use HTTP or HTTPS.
 */
export function validateHttpsUrl(rawUrl: unknown, options?: { allowLoopback?: boolean }): string {
	const allowLoopback = options?.allowLoopback ?? false;
	if (typeof rawUrl !== "string" || !rawUrl.trim() || hasControlChar(rawUrl)) {
		throw new NshHostError("INVALID_ARGS", "MCP HTTP/HTTPS URL is required");
	}
	const trimmed = rawUrl.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP URL");
	}
	if (parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new NshHostError("INVALID_ARGS", "Expected MCP URL without credentials, query, or hash");
	}
	const isLoopback = isLoopbackMcpHost(parsed.hostname) && isLoopbackMcpHost(rawAuthorityHost(trimmed));
	if (allowLoopback && isLoopback) {
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new NshHostError("INVALID_ARGS", "Loopback MCP endpoint must use http: or https:");
		}
		return parsed.href;
	}
	if (parsed.protocol !== "https:") {
		throw new NshHostError("INVALID_ARGS", "Non-loopback MCP endpoints must use HTTPS");
	}
	if (isBlockedMcpHost(parsed.hostname)) {
		throw new NshHostError(
			"INVALID_ARGS",
			"Private, loopback, or local-network MCP HTTPS endpoints are not allowed",
		);
	}
	return parsed.href;
}

export function validateStdioCommand(rawCommand: unknown): string {
	const command = typeof rawCommand === "string" ? rawCommand.trim() : "";
	if (
		!command ||
		command.length > 512 ||
		command.startsWith("-") ||
		hasControlChar(command) ||
		UNSAFE_COMMAND_RE.test(command) ||
		COMMAND_TRAVERSAL_RE.test(command)
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid stdio command");
	}
	return command;
}

export function validateStdioArgs(rawArgs: unknown): string[] {
	if (
		!Array.isArray(rawArgs) ||
		rawArgs.length > 64 ||
		rawArgs.some((a) => typeof a !== "string" || a.length > 4096 || hasControlChar(a))
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid stdio args");
	}
	return rawArgs.map(String);
}

export function validateStdioEnvPatch(
	rawEnv: unknown,
	existing?: Record<string, string>,
): Record<string, string> | undefined {
	if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
		throw new NshHostError("INVALID_ARGS", "Invalid stdio env");
	}
	const entries = Object.entries(rawEnv as Record<string, unknown>);
	if (entries.length === 0) return undefined;
	if (entries.length > 64) {
		throw new NshHostError("INVALID_ARGS", "Too many stdio env entries");
	}
	const next: Record<string, string> = existing ? { ...existing } : {};
	for (const [k, v] of entries) {
		if (!ENV_KEY_RE.test(k) || isBlockedEnvKey(k)) {
			throw new NshHostError("INVALID_ARGS", `Invalid env entry: ${k}`);
		}
		if (v === null) {
			delete next[k];
			continue;
		}
		if (typeof v !== "string" || v.length > 4096 || v.includes("\0")) {
			throw new NshHostError("INVALID_ARGS", `Invalid env entry: ${k}`);
		}
		next[k] = v;
	}
	if (Object.keys(next).length > 64) {
		throw new NshHostError("INVALID_ARGS", "Too many stdio env entries");
	}
	return Object.keys(next).length > 0 ? next : undefined;
}

export function validateStdioConfig(input: McpServerInput): {
	command: string;
	args?: string[];
	env?: Record<string, string>;
} {
	const command = validateStdioCommand(input.command);
	const args = input.args !== undefined ? validateStdioArgs(input.args) : undefined;
	const env = input.env !== undefined ? validateStdioEnvPatch(input.env) : undefined;
	return {
		command,
		...(args ? { args } : {}),
		...(env ? { env } : {}),
	};
}

export function validateHttpHeadersPatch(
	rawHeaders: unknown,
	existing?: Record<string, string>,
): Record<string, string> | undefined {
	if (!rawHeaders || typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
		throw new NshHostError("INVALID_ARGS", "Invalid HTTP headers");
	}
	const entries = Object.entries(rawHeaders as Record<string, unknown>);
	if (entries.length === 0) return undefined;
	if (entries.length > 32) {
		throw new NshHostError("INVALID_ARGS", "Too many HTTP headers");
	}
	const next: Record<string, string> = existing ? { ...existing } : {};
	for (const [k, v] of entries) {
		if (!HEADER_KEY_RE.test(k) || isPrototypeKey(k)) {
			throw new NshHostError("INVALID_ARGS", `Invalid HTTP header name: ${k}`);
		}
		if (v === null) {
			delete next[k];
			continue;
		}
		if (typeof v !== "string" || v.length > 4096 || /[\r\n\0]/.test(v)) {
			throw new NshHostError("INVALID_ARGS", `Invalid HTTP header value: ${k}`);
		}
		next[k] = v;
	}
	if (Object.keys(next).length > 32) {
		throw new NshHostError("INVALID_ARGS", "Too many HTTP headers");
	}
	return Object.keys(next).length > 0 ? next : undefined;
}

export function validateStdioCwd(rawCwd: unknown): string | undefined {
	if (rawCwd === null || rawCwd === "") return undefined;
	if (
		typeof rawCwd !== "string" ||
		rawCwd.trim().length === 0 ||
		rawCwd.length > 1024 ||
		hasControlChar(rawCwd)
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid stdio cwd");
	}
	return rawCwd.trim();
}

export function validateMcpTimeout(rawTimeout: unknown): number | undefined {
	if (rawTimeout === null) return undefined;
	if (
		typeof rawTimeout !== "number" ||
		!Number.isFinite(rawTimeout) ||
		!Number.isInteger(rawTimeout) ||
		rawTimeout < MIN_TIMEOUT_MS ||
		rawTimeout > MAX_TIMEOUT_MS
	) {
		throw new NshHostError(
			"INVALID_ARGS",
			`MCP timeout must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms`,
		);
	}
	return rawTimeout;
}

export function validateMcpDescription(rawDescription: unknown): string | undefined {
	if (rawDescription === null || rawDescription === "") return undefined;
	if (typeof rawDescription !== "string" || rawDescription.length > 512 || hasControlChar(rawDescription)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP description");
	}
	const trimmed = rawDescription.trim();
	return trimmed || undefined;
}

export function validateExposure(raw: unknown): McpExposure {
	if (raw === undefined) return "deferred";
	if (typeof raw !== "string" || !ALLOWED_EXPOSURES.has(raw)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP exposure");
	}
	return raw as McpExposure;
}

function summarizeSecretMap(raw: unknown): McpSecretFieldSummary[] | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const keys = Object.keys(raw as Record<string, unknown>).sort();
	if (keys.length === 0) return undefined;
	return keys.map((key) => {
		const val = (raw as Record<string, unknown>)[key];
		return { key, isSet: typeof val === "string" && val.length > 0 };
	});
}

export function formatMcpEntry(
	entry: ReturnType<ReturnType<typeof mcpSettings>["list"]>[number],
): McpServerView {
	const cfg = entry.config as Record<string, unknown>;
	const isHttp = typeof cfg.url === "string";
	const rawExp = cfg.exposure;
	const exposure: McpExposure =
		typeof rawExp === "string" && ALLOWED_EXPOSURES.has(rawExp) ? (rawExp as McpExposure) : "deferred";
	const headers = isHttp ? summarizeSecretMap(cfg.headers) : undefined;
	const envKeys = !isHttp ? summarizeSecretMap(cfg.env) : undefined;
	const cwd = !isHttp && typeof cfg.cwd === "string" && cfg.cwd ? cfg.cwd : undefined;
	const timeout = typeof cfg.timeout === "number" ? cfg.timeout : undefined;
	const description =
		typeof cfg.description === "string" && cfg.description.trim() ? cfg.description.trim() : undefined;
	return {
		id: entry.name,
		name: entry.name,
		kind: "mcp",
		detail: `${isHttp ? "HTTP" : "stdio"} · ${exposure}`,
		enabled: entry.config.enabled !== false,
		transport: isHttp ? "https" : "stdio",
		exposure,
		scope: entry.scope === "project" ? "project" : "global",
		...(entry.override ? { overriddenByProject: true } : {}),
		...(entry.override || entry.source ? { configPath: entry.override ?? entry.source } : {}),
		...(isHttp ? { url: cfg.url as string } : {}),
		...(!isHttp && typeof cfg.command === "string" ? { command: cfg.command } : {}),
		...(!isHttp && Array.isArray(cfg.args) ? { args: cfg.args as string[] } : {}),
		...(headers ? { headers } : {}),
		...(envKeys ? { envKeys } : {}),
		...(cwd ? { cwd } : {}),
		...(timeout !== undefined ? { timeout } : {}),
		...(description ? { description } : {}),
	};
}
