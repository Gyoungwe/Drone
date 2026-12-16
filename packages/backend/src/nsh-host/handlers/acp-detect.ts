import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import {
	defaultExecFile,
	detectCommandVersion,
	type ExecFileLike,
	findExecutable,
} from "../../session-engine/antigravity-exec";
import { ensureBuiltinMcpEnabled } from "../../session-engine/mcp-config";
import { mcpSettings } from "../../session-engine/mcp-settings";
import { privateState } from "../state";
import { type IntegrationToggleEntry, type NshHostContext, NshHostError } from "../types";
import { isBlockedEnvKey, isBlockedMcpHost, isPrototypeKey } from "./settings-guards";

const ACP_PROBE_TIMEOUT_MS = 2_000;
const MCP_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const UNSAFE_COMMAND_RE = /[;|&$`<>'"!?*]/;
const COMMAND_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ALLOWED_EXPOSURES = new Set(["deferred", "codemode", "hidden", "direct"]);

export interface AcpProbeSpec {
	readonly id: string;
	readonly name: string;
	readonly binaries: readonly string[];
	readonly extraPaths: (home: string, env: NodeJS.ProcessEnv, win: boolean) => string[];
}

export const ACP_SPECS: readonly AcpProbeSpec[] = [
	{
		id: "claude",
		name: "Claude Code",
		binaries: ["claude"],
		extraPaths: (home, env, win) => [
			env.CLAUDE_BIN?.trim() ?? "",
			join(home, ".local", "bin", win ? "claude.exe" : "claude"),
		],
	},
	{
		id: "codex",
		name: "OpenAI Codex CLI",
		binaries: ["codex"],
		extraPaths: (home, env, win) => [
			env.CODEX_BIN?.trim() ?? "",
			join(home, ".local", "bin", win ? "codex.exe" : "codex"),
		],
	},
	{
		id: "agy",
		name: "Google Antigravity CLI",
		binaries: ["agy"],
		extraPaths: (home, env, win) => [
			env.AGY_BIN?.trim() ?? "",
			join(home, ".local", "bin", win ? "agy.exe" : "agy"),
		],
	},
];

export interface AcpDetectOptions {
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
	execFile?: ExecFileLike;
	findBinary?: (spec: AcpProbeSpec) => string | null;
}

interface AcpSavedState {
	enabled: boolean;
	fullPermissions: boolean;
}

function resolveBinary(spec: AcpProbeSpec, opts: AcpDetectOptions): string | null {
	if (opts.findBinary) return opts.findBinary(spec);
	const env = opts.env ?? process.env;
	const home = opts.homeDir ?? homedir();
	const win = (opts.platform ?? process.platform) === "win32";
	const names = win ? spec.binaries.flatMap((b) => [`${b}.exe`, `${b}.cmd`, b]) : [...spec.binaries];
	return findExecutable(names, spec.extraPaths(home, env, win), env);
}

export async function detectAcpIntegrations(
	ctx: NshHostContext,
	opts: AcpDetectOptions = {},
): Promise<IntegrationToggleEntry[]> {
	const store = privateState<Record<string, AcpSavedState>>(ctx, "acp-agents", () => ({}));
	const saved = await store.read().catch(() => ({}) as Record<string, AcpSavedState>);
	const execFn = opts.execFile ?? defaultExecFile;
	const detected = await Promise.all(
		ACP_SPECS.map(async (spec): Promise<IntegrationToggleEntry | null> => {
			const binaryPath = resolveBinary(spec, opts);
			if (!binaryPath) return null;
			const version = await detectCommandVersion(binaryPath, execFn, ACP_PROBE_TIMEOUT_MS);
			const id = `acp:${spec.id}`;
			const pref = saved[id] ?? { enabled: false, fullPermissions: true };
			const verLabel = version ? `v${version.replace(/^v/i, "")}` : "installed";
			return {
				id,
				kind: "acp",
				name: spec.name,
				detail: `${verLabel} · ${binaryPath} · ${pref.fullPermissions ? "完全权限（宿主托管）" : "受控权限"}`,
				enabled: pref.enabled,
				...(version ? { version } : {}),
				binaryPath,
				fullPermission: pref.fullPermissions,
				fullPermissions: pref.fullPermissions,
				toolRouting: true,
				available: true,
				routeCapabilities: ["tools", "skills", "mcp", "host-permission-gate"],
			};
		}),
	);
	return detected.filter((item): item is IntegrationToggleEntry => item !== null);
}

export async function toggleAcpIntegration(
	ctx: NshHostContext,
	id: string,
	enabled: boolean,
	opts: AcpDetectOptions = {},
): Promise<IntegrationToggleEntry> {
	const list = await detectAcpIntegrations(ctx, opts);
	const existing = list.find((item) => item.id === id);
	if (!existing) throw new NshHostError("NOT_FOUND", `Unknown ACP integration: ${id}`);
	const store = privateState<Record<string, AcpSavedState>>(ctx, "acp-agents", () => ({}));
	await store.update((old) => ({
		...old,
		[id]: { enabled, fullPermissions: old[id]?.fullPermissions ?? true },
	}));
	const refreshed = (await detectAcpIntegrations(ctx, opts)).find((item) => item.id === id);
	if (!refreshed) throw new NshHostError("NOT_FOUND", `ACP integration disappeared: ${id}`);
	return refreshed;
}

export interface McpServerInput {
	name?: unknown;
	transport?: unknown;
	url?: unknown;
	command?: unknown;
	args?: unknown;
	env?: unknown;
	exposure?: unknown;
	enabled?: unknown;
}

export function validateMcpName(rawName: unknown): string {
	const name = typeof rawName === "string" ? rawName.trim() : "";
	if (!MCP_NAME_RE.test(name) || isPrototypeKey(name)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP server name");
	}
	return name;
}

export function validateHttpsUrl(rawUrl: unknown): string {
	if (typeof rawUrl !== "string" || !rawUrl.trim() || hasControlChar(rawUrl)) {
		throw new NshHostError("INVALID_ARGS", "HTTPS URL is required");
	}
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new NshHostError("INVALID_ARGS", "Invalid HTTPS URL");
	}
	if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new NshHostError("INVALID_ARGS", "Expected HTTPS endpoint without credentials or query");
	}
	if (isBlockedMcpHost(parsed.hostname)) {
		throw new NshHostError(
			"INVALID_ARGS",
			"Private, loopback, or local-network MCP HTTPS endpoints are not allowed",
		);
	}
	return parsed.href;
}

export function validateStdioConfig(input: McpServerInput): {
	command: string;
	args?: string[];
	env?: Record<string, string>;
} {
	const command = typeof input.command === "string" ? input.command.trim() : "";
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
	let args: string[] | undefined;
	if (input.args !== undefined) {
		if (
			!Array.isArray(input.args) ||
			input.args.length > 64 ||
			input.args.some((a) => typeof a !== "string" || a.length > 4096 || hasControlChar(a))
		) {
			throw new NshHostError("INVALID_ARGS", "Invalid stdio args");
		}
		args = input.args.map(String);
	}
	let env: Record<string, string> | undefined;
	if (input.env !== undefined) {
		if (!input.env || typeof input.env !== "object" || Array.isArray(input.env)) {
			throw new NshHostError("INVALID_ARGS", "Invalid stdio env");
		}
		const entries = Object.entries(input.env as Record<string, unknown>);
		if (entries.length > 64) {
			throw new NshHostError("INVALID_ARGS", "Too many stdio env entries");
		}
		env = {};
		for (const [k, v] of entries) {
			if (
				!ENV_KEY_RE.test(k) ||
				isBlockedEnvKey(k) ||
				typeof v !== "string" ||
				v.length > 4096 ||
				v.includes("\0")
			) {
				throw new NshHostError("INVALID_ARGS", `Invalid env entry: ${k}`);
			}
			env[k] = v;
		}
	}
	return {
		command,
		...(args ? { args } : {}),
		...(env && Object.keys(env).length ? { env } : {}),
	};
}

function validateExposure(raw: unknown): "deferred" | "codemode" | "hidden" | "direct" {
	if (raw === undefined) return "deferred";
	if (typeof raw !== "string" || !ALLOWED_EXPOSURES.has(raw)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP exposure");
	}
	return raw as "deferred" | "codemode" | "hidden" | "direct";
}

async function readMcpJson(agentDir: string): Promise<Record<string, unknown>> {
	const file = join(agentDir, "mcp.json");
	if (!existsSync(file)) return { mcpServers: {} };
	const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { mcpServers: {} };
	return parsed as Record<string, unknown>;
}

async function writeMcpJson(agentDir: string, doc: Record<string, unknown>): Promise<void> {
	const file = join(agentDir, "mcp.json");
	await atomicWriteFile(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
}

export function formatMcpEntry(
	entry: ReturnType<ReturnType<typeof mcpSettings>["list"]>[number],
): IntegrationToggleEntry {
	const isHttp = "url" in entry.config && typeof entry.config.url === "string";
	const stdioCfg = !isHttp ? (entry.config as { command?: string; args?: string[] }) : undefined;
	const rawExp = (entry.config as { exposure?: unknown }).exposure;
	const exposure =
		typeof rawExp === "string" && ALLOWED_EXPOSURES.has(rawExp)
			? (rawExp as "deferred" | "codemode" | "hidden" | "direct")
			: "codemode";
	return {
		id: entry.name,
		name: entry.name,
		kind: "mcp",
		detail: `${isHttp ? "HTTP" : "stdio"} · ${exposure}`,
		enabled: entry.config.enabled !== false,
		transport: isHttp ? "https" : "stdio",
		exposure,
		...(isHttp ? { url: (entry.config as { url: string }).url } : {}),
		...(stdioCfg?.command ? { command: stdioCfg.command } : {}),
		...(stdioCfg?.args ? { args: stdioCfg.args } : {}),
	};
}

export async function addMcpServerStructured(
	agentDir: string,
	input: McpServerInput,
): Promise<IntegrationToggleEntry> {
	const name = validateMcpName(input.name);
	const api = mcpSettings(agentDir);
	if (api.list().some((s) => s.name === name)) {
		throw new NshHostError("INVALID_ARGS", `MCP server already exists: ${name}`);
	}
	const transport =
		input.transport === "stdio" || (input.transport === undefined && input.command !== undefined)
			? "stdio"
			: input.transport === "https" || input.transport === undefined
				? "https"
				: null;
	if (!transport) throw new NshHostError("INVALID_ARGS", "Unsupported MCP transport");
	const exposure = validateExposure(input.exposure);
	const entryConfig =
		transport === "https"
			? { url: validateHttpsUrl(input.url), exposure }
			: { ...validateStdioConfig(input), exposure };

	const doc = await readMcpJson(agentDir);
	const servers =
		doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
			? { ...(doc.mcpServers as Record<string, unknown>) }
			: {};
	servers[name] = entryConfig;
	await writeMcpJson(agentDir, { ...doc, mcpServers: servers });
	ensureBuiltinMcpEnabled(agentDir);
	const created = api.list().find((s) => s.name === name);
	if (!created) throw new NshHostError("WRITE_FAILED", "MCP server verification failed");
	return formatMcpEntry(created);
}

export async function updateMcpServerStructured(
	agentDir: string,
	rawName: unknown,
	rawPatch: unknown,
): Promise<IntegrationToggleEntry> {
	const name = validateMcpName(rawName);
	const api = mcpSettings(agentDir);
	const existing = api.list().find((s) => s.name === name);
	if (!existing) throw new NshHostError("NOT_FOUND", `Unknown MCP server: ${name}`);
	if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
		throw new NshHostError("INVALID_ARGS", "Expected MCP server patch object");
	}
	const patch = rawPatch as McpServerInput;
	const doc = await readMcpJson(agentDir);
	const servers =
		doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
			? { ...(doc.mcpServers as Record<string, unknown>) }
			: {};
	const current = (servers[name] as Record<string, unknown> | undefined) ?? { ...existing.config };
	const next: Record<string, unknown> = { ...current };

	if (patch.enabled !== undefined) {
		if (typeof patch.enabled !== "boolean")
			throw new NshHostError("INVALID_ARGS", "Expected boolean enabled");
		next.enabled = patch.enabled;
	}
	if (patch.exposure !== undefined) {
		next.exposure = validateExposure(patch.exposure);
	}
	if (patch.transport !== undefined && patch.transport !== "https" && patch.transport !== "stdio") {
		throw new NshHostError("INVALID_ARGS", "Unsupported MCP transport");
	}
	if (
		(patch.transport === "https" && patch.command !== undefined) ||
		(patch.transport === "stdio" && patch.url !== undefined)
	) {
		throw new NshHostError("INVALID_ARGS", "Conflicting MCP transport fields");
	}
	const isSwitchToHttps =
		patch.transport === "https" || (patch.url !== undefined && patch.transport !== "stdio");
	const isSwitchToStdio =
		patch.transport === "stdio" || (patch.command !== undefined && patch.transport !== "https");

	if (isSwitchToHttps) {
		next.url = validateHttpsUrl(patch.url ?? current.url);
		delete next.command;
		delete next.args;
		delete next.env;
	} else if (isSwitchToStdio || patch.args !== undefined || patch.env !== undefined) {
		const stdio = validateStdioConfig({
			command: patch.command ?? current.command,
			args: patch.args ?? current.args,
			env: patch.env ?? current.env,
		});
		next.command = stdio.command;
		if (stdio.args) next.args = stdio.args;
		else delete next.args;
		if (stdio.env) next.env = stdio.env;
		else delete next.env;
		delete next.url;
	}

	servers[name] = next;
	await writeMcpJson(agentDir, { ...doc, mcpServers: servers });
	if (next.enabled !== false) ensureBuiltinMcpEnabled(agentDir);
	const updated = api.list().find((s) => s.name === name);
	if (!updated) throw new NshHostError("WRITE_FAILED", "MCP server update verification failed");
	return formatMcpEntry(updated);
}
