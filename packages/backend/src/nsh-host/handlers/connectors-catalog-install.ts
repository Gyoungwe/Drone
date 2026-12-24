import { isWriteApprovalMcpServerConfig } from "@gyoungwe/drone-contracts/permissions";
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

function resolveSafeExposure(id: string, rawExposure: unknown): ConnectorCatalogExposure {
	if (id.toLowerCase() === "tooluniverse") return "codemode";
	if (rawExposure === undefined)
		return CURATED_RESEARCH_CONNECTORS.find((item) => item.id === id)?.defaultExposure ?? "deferred";
	if (rawExposure !== "deferred" && rawExposure !== "codemode") {
		throw new NshHostError("INVALID_ARGS", "Catalog connectors only allow 'deferred' or 'codemode' exposure");
	}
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
	const env = rec.env !== undefined ? validateStdioEnvPatch(rec.env) : undefined;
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
	const exposure = resolveSafeExposure(rawId || serverName, rec.exposure);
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
