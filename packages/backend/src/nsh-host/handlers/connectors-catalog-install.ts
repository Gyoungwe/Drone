import { isWriteApprovalMcpServerConfig } from "@gyoungwe/drone-contracts/permissions";
import { isSensitiveConnectorEnvKey } from "../../plugins/account-migration";
import { ensureBuiltinMcpEnabled } from "../../session-engine/mcp-config";
import {
	type McpJsonTarget,
	trustedProjectMcpTarget,
	updateMcpJson,
} from "../../session-engine/mcp-json-store";
import { type McpSettingsScope, mcpSettings } from "../../session-engine/mcp-settings";
import {
	type ConnectorCatalogExposure,
	type InstallCatalogConnectorResult,
	type IntegrationToggleEntry,
	type McpReloadReceipt,
	type NshHostContext,
	NshHostError,
} from "../types";
import { auditBioContextStdioConfig } from "./biocontext-parser";
import { CURATED_RESEARCH_CONNECTORS } from "./connectors-catalog-data";
import { asRecord, isBlockedConnectorVendor, trimmedString } from "./connectors-registry-parsers";
import {
	formatMcpEntry,
	validateHttpsUrl,
	validateStdioArgs,
	validateStdioCommand,
	validateStdioEnvPatch,
} from "./mcp-validation";
import { resolveProjectScope } from "./project-scope";
import { isPrototypeKey } from "./settings-guards";

const UNRESOLVED_URL_TEMPLATE_RE = /\{[^}]+\}|<[^>]+>|%7b[^%]+%7d|%3c[^%]+%3e|YOUR_/i;
const SAFE_MCP_SERVER_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_MCP_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function badArgs(msg: string): never {
	throw new NshHostError("INVALID_ARGS", msg);
}

const slugifyMcpServerName = (raw: string): string =>
	raw
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z0-9-]+/g, "-")
		.replaceAll(/^-+|-+$/g, "")
		.slice(0, 64)
		.replaceAll(/-+$/g, "");

export function resolveMcpServerName(rawId?: string, rawName?: string): string {
	const [id, name] = [(rawId ?? "").trim(), (rawName ?? "").trim()];
	if (
		(!id && !name) ||
		id.includes("..") ||
		name.includes("..") ||
		isPrototypeKey(id) ||
		isPrototypeKey(name)
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP server name");
	}
	if (name && SAFE_MCP_SERVER_NAME_RE.test(name)) return name;
	const rawCandidate = id
		? SAFE_MCP_SERVER_NAME_RE.test(id)
			? id
			: SAFE_MCP_ID_RE.test(id)
				? id.toLowerCase().replaceAll(".", "-")
				: slugifyMcpServerName(id)
		: slugifyMcpServerName(name);
	const normalized = rawCandidate
		.replaceAll(/^-+|-+$/g, "")
		.slice(0, 64)
		.replaceAll(/-+$/g, "");
	if (!normalized || !SAFE_MCP_SERVER_NAME_RE.test(normalized) || isPrototypeKey(normalized)) {
		throw new NshHostError("INVALID_ARGS", "Invalid MCP server name");
	}
	return normalized;
}

const LARGE_TOOLSET_THRESHOLD = 100;

function stripConnectorPkgSpec(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	const val =
		trimmed.startsWith("-") && trimmed.includes("=") ? trimmed.slice(trimmed.indexOf("=") + 1) : trimmed;
	return val.replace(/(?!^)(?:@|==|\[).*$/u, "");
}

const TOOLUNIVERSE_TOKENS = new Set([
	"tooluniverse",
	"tooluniverse-smcp",
	"tooluniverse-smcp-stdio",
	"tooluniverse-smcp-server",
	"tooluniverse-mcp",
]);

function isToolUniverseConnector(identifiers: readonly string[], args: readonly string[]): boolean {
	if (
		identifiers.some((v) => {
			const norm = stripConnectorPkgSpec(v);
			return TOOLUNIVERSE_TOKENS.has(norm) || norm === "mims-harvard/tooluniverse";
		})
	) {
		return true;
	}
	return args.some((a) => TOOLUNIVERSE_TOKENS.has(stripConnectorPkgSpec(a)));
}

function resolveSafeExposure(
	identifiers: readonly string[],
	args: readonly string[],
	rawExposure: unknown,
	sourceId: string,
	toolCount?: number,
): ConnectorCatalogExposure {
	if (rawExposure !== undefined && rawExposure !== "deferred" && rawExposure !== "codemode") {
		throw new NshHostError("INVALID_ARGS", "Catalog connectors only allow 'deferred' or 'codemode' exposure");
	}
	if (
		isToolUniverseConnector(identifiers, args) ||
		(typeof toolCount === "number" && toolCount >= LARGE_TOOLSET_THRESHOLD)
	) {
		return "codemode";
	}
	if (sourceId === "biocontext-registry") return "deferred";
	if (rawExposure === undefined)
		return (
			CURATED_RESEARCH_CONNECTORS.find((item) => item.id === identifiers[0])?.defaultExposure ?? "deferred"
		);
	return rawExposure;
}

function buildConnectorMcpConfig(
	rec: Record<string, unknown>,
	exposure: ConnectorCatalogExposure,
	connectorId: string,
): Record<string, unknown> {
	const curated = CURATED_RESEARCH_CONNECTORS.find(
		(item) => item.id.toLowerCase() === connectorId.toLowerCase(),
	);
	if (rec.transport === "streamable-http") {
		const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
		if (!rawUrl || UNRESOLVED_URL_TEMPLATE_RE.test(rawUrl))
			badArgs("Replace placeholder segments in connector URL before installing");
		return {
			url: validateHttpsUrl(rawUrl, { allowLoopback: false }),
			exposure,
			...(curated?.requiresWriteApproval || rec.requiresWriteApproval === true
				? { requiresWriteApproval: true }
				: {}),
		};
	}
	const command = validateStdioCommand(rec.command);
	const args = rec.args !== undefined ? validateStdioArgs(rec.args) : undefined;
	const sourceId = trimmedString(rec.sourceId);
	const matchesCuratedStdio =
		curated?.transport === "stdio" &&
		curated.command === command &&
		(curated.args ?? []).length === (args ?? []).length &&
		(curated.args ?? []).every((v, idx) => v === (args ?? [])[idx]);
	if (sourceId === "biocontext-registry" || !matchesCuratedStdio) {
		const audit = auditBioContextStdioConfig(command, args ?? []);
		if (!audit.ok) badArgs(`Blocked unsafe stdio connector configuration: ${audit.reason}`);
	}
	const rawEnv = rec.env !== undefined ? validateStdioEnvPatch(rec.env) : undefined;
	const env = rawEnv ? stripSensitiveConnectorEnv(rawEnv) : undefined;
	const base: Record<string, unknown> = {
		command,
		...(args ? { args } : {}),
		...(env ? { env } : {}),
		exposure,
	};
	if (
		curated?.requiresWriteApproval === true ||
		rec.requiresWriteApproval === true ||
		isWriteApprovalMcpServerConfig(base)
	) {
		base.requiresWriteApproval = true;
	}
	return base;
}

function stripSensitiveConnectorEnv(env: Record<string, string>): Record<string, string> | undefined {
	const safe: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (isSensitiveConnectorEnvKey(key)) {
			throw new NshHostError(
				"SECRET_IN_CONFIG_FORBIDDEN",
				`Sensitive env key "${key}" must be stored in HostCredentialVault via accounts.connect, not mcp.json`,
			);
		}
		safe[key] = value;
	}
	return Object.keys(safe).length > 0 ? safe : undefined;
}

function scrubMergedSensitiveResiduals(entry: Record<string, unknown>): void {
	if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
		const cleaned: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
			if (!isSensitiveConnectorEnvKey(k)) cleaned[k] = v;
		}
		if (Object.keys(cleaned).length > 0) entry.env = cleaned;
		else delete entry.env;
	}
	if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
		const cleaned: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(entry.headers as Record<string, unknown>)) {
			if (!/^(?:authorization|x-api-key|api-key|x-auth-token)$/iu.test(k)) cleaned[k] = v;
		}
		if (Object.keys(cleaned).length > 0) entry.headers = cleaned;
		else delete entry.headers;
	}
}

async function persistConnectorServer(
	agentDir: string,
	serverName: string,
	entryConfig: Record<string, unknown>,
	target: McpJsonTarget,
	readScope?: McpSettingsScope,
): Promise<IntegrationToggleEntry> {
	await updateMcpJson(target, (servers) => {
		const next: Record<string, unknown> = {
			...(asRecord(servers[serverName]) ?? {}),
			...entryConfig,
			enabled: true,
		};
		scrubMergedSensitiveResiduals(next);
		if ("url" in entryConfig) {
			delete next.command;
			delete next.args;
			delete next.env;
			delete next.cwd;
		} else {
			delete next.url;
			delete next.headers;
			delete next.oauth;
			delete next.auth;
			if (!("args" in entryConfig)) delete next.args;
			if (!("env" in entryConfig)) delete next.env;
		}
		return { ...servers, [serverName]: next };
	});
	ensureBuiltinMcpEnabled(agentDir, readScope?.projectTrusted ? readScope.cwd : undefined);
	const saved = mcpSettings(agentDir, readScope)
		.list()
		.find((s) => s.name === serverName);
	if (!saved) throw new NshHostError("WRITE_FAILED", "MCP server verification failed");
	return formatMcpEntry(saved);
}

export async function installCatalogConnector(
	ctx: NshHostContext,
	rawInput: unknown,
): Promise<InstallCatalogConnectorResult> {
	const rec = asRecord(rawInput);
	if (!rec) badArgs("Expected connector installation input object");
	const [rawId, rawName] = [trimmedString(rec.id), trimmedString(rec.name)];
	if (!rawId && !rawName) badArgs("Connector id or name is required");
	const argsList = Array.isArray(rec.args) ? rec.args.filter((a): a is string => typeof a === "string") : [];
	if (
		isBlockedConnectorVendor([
			rawId,
			rawName,
			trimmedString(rec.url),
			trimmedString(rec.command),
			...argsList,
		])
	)
		throw new NshHostError("LICENSE_BLOCKED", "Blocked proprietary connector vendor (Augmented-Nature)");
	if (rec.transport !== "streamable-http" && rec.transport !== "stdio")
		badArgs("Unsupported connector transport");

	const requestedScope =
		rec.scope === "project"
			? "project"
			: rec.scope === "global" || rec.scope === undefined
				? "global"
				: badArgs("Invalid MCP scope");
	const rawCwd = rec.cwd ?? rec.projectCwd;
	let target: McpJsonTarget = { scope: "global", agentDir: ctx.agentDir };
	let readScope: McpSettingsScope | undefined;
	if (requestedScope === "project") {
		if (!rawCwd) badArgs("Project cwd is required for project-scoped installation");
		const resolved = resolveProjectScope(ctx, rawCwd, ctx.agentDir);
		target = trustedProjectMcpTarget(
			ctx.agentDir,
			resolved.cwd,
			resolved.projectTrusted,
			(msg) => new NshHostError("UNTRUSTED_PROJECT", msg),
		);
		readScope = resolved;
	}

	const serverName = resolveMcpServerName(rawId, rawName);
	const toolCount =
		typeof rec.toolCount === "number" && Number.isFinite(rec.toolCount) ? rec.toolCount : undefined;
	const exposure = resolveSafeExposure(
		[rawId || serverName, rawName, serverName].filter(Boolean),
		argsList,
		rec.exposure,
		trimmedString(rec.sourceId),
		toolCount,
	);
	const created = await persistConnectorServer(
		ctx.agentDir,
		serverName,
		buildConnectorMcpConfig(rec, exposure, rawId || serverName),
		target,
		readScope,
	);
	const reload: McpReloadReceipt | undefined = await ctx.backend.sessions?.reloadMcpSessions?.(
		target.scope === "project" ? target.cwd : undefined,
	);
	return { ok: true, serverName: created.id, exposure, entry: created, ...(reload ? { reload } : {}) };
}
