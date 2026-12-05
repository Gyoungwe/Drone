import { join } from "node:path";
import type { McpManifestPreview, McpManifestReceipt, McpManifestServer } from "@drone/shared";
import { JsonStore } from "../json-store";
import {
	decodeUtf8Text,
	downloadHttps,
	type HttpsDownloadFetcher,
	parseHttpsUrl,
} from "../services/https-download";
import { getAgentDir } from "../session-engine/sdk";
import type { McpServicePort } from "./service";

/**
 * "Add MCP server from URL": a small JSON manifest describing exactly one server, either
 * `{ name, command, args?, description? }` / `{ name, url, description? }` or the common
 * `{ mcpServers: { <name>: { command, args } } }` form with a single entry.
 *
 * The manifest may launch a local command, so installation is two-phase: `previewMcpManifest`
 * returns the exact command/URL and SHA-256 for the user to confirm, and `installMcpManifest`
 * only writes when the re-downloaded bytes still hash to the confirmed value. Credentials
 * (`env`, `headers`) are never accepted from a URL; the user adds them in the config file.
 */
const MAX_MANIFEST_BYTES = 64 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SERVER_KEYS = new Set(["command", "args", "url", "description", "protocol"]);
const VALID_PROTOCOLS = new Set(["2026-07-28", "auto"]);
const CREDENTIAL_KEYS = new Set(["env", "headers", "auth", "bearerToken", "oauth"]);

type ManifestRecord = Record<string, unknown>;
type McpConfigPort = Pick<McpServicePort, "getConfig" | "setServerEnabled">;

export interface McpManifestOptions {
	readonly mcp: McpConfigPort;
	readonly agentDir?: string;
	readonly fetcher?: HttpsDownloadFetcher;
}

function objectOf(value: unknown, label: string): ManifestRecord {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as ManifestRecord;
}

function hasControl(value: string): boolean {
	return [...value].some((char) => {
		const code = char.charCodeAt(0);
		return code < 0x20 || code === 0x7f;
	});
}

function boundedText(value: unknown, label: string, max: number): string {
	if (typeof value !== "string" || !value.trim() || value.length > max || hasControl(value))
		throw new Error(`MCP manifest ${label} is invalid`);
	return value;
}

function checkKeys(entry: ManifestRecord, allowed: ReadonlySet<string>): void {
	for (const key of Object.keys(entry)) {
		if (CREDENTIAL_KEYS.has(key))
			throw new Error(`MCP manifest field "${key}" is not accepted from a URL; add credentials in mcp.json`);
		if (!allowed.has(key)) throw new Error(`MCP manifest field "${key}" is not supported`);
	}
}

function serverFrom(name: unknown, entry: ManifestRecord, description: unknown): McpManifestServer {
	if (typeof name !== "string" || !NAME.test(name)) throw new Error("MCP manifest name is invalid");
	const hasCommand = entry.command !== undefined;
	if (hasCommand === (entry.url !== undefined))
		throw new Error("MCP manifest must declare exactly one of command or url");
	const text = description === undefined ? undefined : boundedText(description, "description", 1000);
	let protocol: "2026-07-28" | "auto" | undefined;
	if (entry.protocol !== undefined) {
		if (typeof entry.protocol !== "string" || !VALID_PROTOCOLS.has(entry.protocol)) {
			throw new Error("MCP manifest protocol is invalid");
		}
		protocol = entry.protocol as "2026-07-28" | "auto";
	}
	const base = {
		name,
		...(text ? { description: text.trim() } : {}),
		...(protocol ? { protocol } : {}),
	};
	if (!hasCommand) {
		if (entry.args !== undefined) throw new Error("MCP manifest args require a command");
		return { ...base, transport: "http", url: parseHttpsUrl(boundedText(entry.url, "url", 4096)).href };
	}
	const command = boundedText(entry.command, "command", 256);
	if (/\s/u.test(command))
		throw new Error("MCP manifest command must be one executable; put options in args");
	const rawArgs = entry.args ?? [];
	if (!Array.isArray(rawArgs) || rawArgs.length > 64) throw new Error("MCP manifest args are invalid");
	const args = rawArgs.map((arg) => {
		if (typeof arg !== "string" || arg.length > 1024 || hasControl(arg))
			throw new Error("MCP manifest args are invalid");
		return arg;
	});
	return { ...base, transport: "stdio", command, args };
}

/** Validate manifest text at the trust boundary; returns the single server it describes. */
export function parseMcpManifest(text: string): McpManifestServer {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("MCP manifest is not valid JSON");
	}
	const manifest = objectOf(parsed, "MCP manifest");
	if (manifest.mcpServers === undefined) {
		checkKeys(manifest, new Set([...SERVER_KEYS, "name", "$schema"]));
		return serverFrom(manifest.name, manifest, manifest.description);
	}
	checkKeys(manifest, new Set(["mcpServers", "$schema"]));
	const entries = Object.entries(objectOf(manifest.mcpServers, "mcpServers"));
	const [only] = entries;
	if (!only || entries.length !== 1) throw new Error("MCP manifest must describe exactly one server");
	const [name, raw] = only;
	const entry = objectOf(raw, "MCP server");
	checkKeys(entry, SERVER_KEYS);
	return serverFrom(name, entry, entry.description);
}

async function fetchManifest(url: string, fetcher?: HttpsDownloadFetcher) {
	const download = await downloadHttps(url, {
		maxBytes: MAX_MANIFEST_BYTES,
		accept: "application/json, text/plain;q=0.5",
		fetcher,
	});
	return { download, server: parseMcpManifest(decodeUtf8Text(download.bytes)) };
}

/** Read-only preview: what would be added and whether the name is already taken. */
export async function previewMcpManifest(
	url: string,
	options: McpManifestOptions,
): Promise<McpManifestPreview> {
	const { download, server } = await fetchManifest(url, options.fetcher);
	const config = await options.mcp.getConfig();
	return {
		manifestUrl: download.url,
		finalUrl: download.finalUrl,
		sha256: download.sha256,
		bytes: download.bytes.length,
		server,
		conflict: config.servers.some((item) => item.name === server.name),
	};
}

function userConfigStore(path: string): JsonStore<ManifestRecord> {
	return new JsonStore<ManifestRecord>({
		path,
		storageId: "agent-mcp",
		defaultValue: () => ({}),
		mode: 0o600,
		parse: (raw) => objectOf(JSON.parse(raw.replace(/^\uFEFF/u, "")), "mcp.json"),
	});
}

function configEntry(server: McpManifestServer): ManifestRecord {
	const protocol = server.protocol ? { protocol: server.protocol } : {};
	return server.transport === "stdio"
		? { command: server.command, args: server.args ?? [], ...protocol }
		: { url: server.url, ...protocol };
}

async function writeServer(path: string, server: McpManifestServer): Promise<void> {
	await userConfigStore(path).update((value) => {
		const key =
			value["mcp-servers"] !== undefined && value.mcpServers === undefined ? "mcp-servers" : "mcpServers";
		const servers = objectOf(value[key] ?? {}, key);
		if (Object.hasOwn(servers, server.name)) throw new Error(`MCP server already configured: ${server.name}`);
		value[key] = { ...servers, [server.name]: configEntry(server) };
	});
}

function assertReadBack(receipt: McpManifestReceipt): void {
	const { server, configPath, config } = receipt;
	const found = config.servers.find((item) => item.name === server.name);
	if (
		!found ||
		found.disabled ||
		found.sourcePath !== configPath ||
		found.command !== server.command ||
		found.url !== server.url
	)
		throw new Error(`MCP server ${server.name} could not be verified after installation`);
}

/**
 * Install a previewed manifest into the user-level Pi `mcp.json`. The confirmed `sha256` must match
 * the re-downloaded bytes; an existing server of the same name is never overwritten. Enabling goes
 * through `setServerEnabled`, which reloads sessions and returns the configuration read back.
 */
export async function installMcpManifest(
	url: string,
	sha256: string,
	options: McpManifestOptions,
): Promise<McpManifestReceipt> {
	const { download, server } = await fetchManifest(url, options.fetcher);
	if (download.sha256 !== sha256)
		throw new Error("MCP manifest changed since it was previewed; preview it again before installing");
	const current = await options.mcp.getConfig();
	if (current.servers.some((item) => item.name === server.name))
		throw new Error(`MCP server already configured: ${server.name}`);
	const configPath = join(options.agentDir ?? getAgentDir(), "mcp.json");
	await writeServer(configPath, server);
	const config = await options.mcp.setServerEnabled(server.name, true);
	const receipt = {
		manifestUrl: download.url,
		finalUrl: download.finalUrl,
		sha256,
		server,
		configPath,
		config,
	};
	assertReadBack(receipt);
	return receipt;
}
