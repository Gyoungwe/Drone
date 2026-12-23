import { ensureBuiltinMcpEnabled } from "../../session-engine/mcp-config";
import {
	clearMcpOAuthCredentials,
	type McpJsonTarget,
	removeMcpServerInJson,
	updateMcpJson,
	upsertMcpServerInJson,
} from "../../session-engine/mcp-json-store";
import { type McpSettingsScope, mcpSettings } from "../../session-engine/mcp-settings";
import { NshHostError } from "../types";
import {
	formatMcpEntry,
	type McpServerInput,
	type McpServerView,
	validateExposure,
	validateHttpHeadersPatch,
	validateHttpsUrl,
	validateMcpDescription,
	validateMcpName,
	validateMcpTimeout,
	validateStdioArgs,
	validateStdioCommand,
	validateStdioCwd,
	validateStdioEnvPatch,
} from "./mcp-validation";

export interface McpCrudScope {
	readonly scope?: "global" | "project";
	readonly cwd?: string;
	readonly projectTrusted?: boolean;
}

function asStringMap(raw: unknown): Record<string, string> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof v === "string") out[k] = v;
	}
	return out;
}

function normalizeTransport(raw: unknown): "https" | "stdio" | undefined {
	if (raw === undefined) return undefined;
	if (raw === "https" || raw === "streamable-http") return "https";
	if (raw === "stdio") return "stdio";
	throw new NshHostError("INVALID_ARGS", "Unsupported MCP transport");
}

function resolveWriteTarget(
	agentDir: string,
	crudScope?: McpCrudScope,
): {
	target: McpJsonTarget;
	readScope?: McpSettingsScope;
} {
	if (crudScope?.scope === "project") {
		if (!crudScope.cwd) {
			throw new NshHostError("INVALID_ARGS", "Project cwd is required for project-scoped MCP writes");
		}
		if (!crudScope.projectTrusted) {
			throw new NshHostError("UNTRUSTED_PROJECT", "Project must be trusted before writing .pi/mcp.json");
		}
		return {
			target: { scope: "project", agentDir, cwd: crudScope.cwd, projectTrusted: true },
			readScope: { cwd: crudScope.cwd, projectTrusted: true },
		};
	}
	const readScope =
		crudScope?.cwd !== undefined
			? { cwd: crudScope.cwd, projectTrusted: Boolean(crudScope.projectTrusted) }
			: undefined;
	return { target: { scope: "global", agentDir }, ...(readScope ? { readScope } : {}) };
}

function clearStdioFields(next: Record<string, unknown>): void {
	delete next.command;
	delete next.args;
	delete next.env;
	delete next.cwd;
}

function clearHttpFields(next: Record<string, unknown>): void {
	delete next.url;
	delete next.headers;
	delete next.oauth;
	delete next.auth;
}

function applyCommonFields(next: Record<string, unknown>, patch: McpServerInput): void {
	if (patch.timeout !== undefined) {
		const timeout = validateMcpTimeout(patch.timeout);
		if (timeout !== undefined) next.timeout = timeout;
		else delete next.timeout;
	}
	if (patch.description !== undefined) {
		const description = validateMcpDescription(patch.description);
		if (description !== undefined) next.description = description;
		else delete next.description;
	}
}

export async function addMcpServerStructured(
	agentDir: string,
	input: McpServerInput,
	crudScope?: McpCrudScope,
): Promise<McpServerView> {
	const name = validateMcpName(input.name);
	const { target, readScope } = resolveWriteTarget(agentDir, crudScope);
	const api = mcpSettings(agentDir, readScope);
	const existing = api.list().find((s) => s.name === name);
	if (existing && (target.scope === "global" || existing.scope === "project")) {
		throw new NshHostError("INVALID_ARGS", `MCP server already exists: ${name}`);
	}
	const requestedTransport = normalizeTransport(input.transport);
	if (
		(input.url !== undefined && input.command !== undefined) ||
		(requestedTransport === "https" && input.command !== undefined) ||
		(requestedTransport === "stdio" && input.url !== undefined)
	) {
		throw new NshHostError("INVALID_ARGS", "Conflicting MCP transport fields");
	}
	const transport = requestedTransport ?? (input.command !== undefined ? "stdio" : "https");
	const exposure = validateExposure(input.exposure);
	const entryConfig: Record<string, unknown> = { exposure };
	if (transport === "https") {
		entryConfig.url = validateHttpsUrl(input.url, { allowLoopback: true });
		if (input.headers !== undefined) {
			const headers = validateHttpHeadersPatch(input.headers);
			if (headers) entryConfig.headers = headers;
		}
	} else {
		entryConfig.command = validateStdioCommand(input.command);
		if (input.args !== undefined) entryConfig.args = validateStdioArgs(input.args);
		if (input.env !== undefined) {
			const env = validateStdioEnvPatch(input.env);
			if (env) entryConfig.env = env;
		}
		if (input.cwd !== undefined) {
			const stdioCwd = validateStdioCwd(input.cwd);
			if (stdioCwd) entryConfig.cwd = stdioCwd;
		}
	}
	applyCommonFields(entryConfig, input);
	await upsertMcpServerInJson(target, name, entryConfig);
	ensureBuiltinMcpEnabled(agentDir, readScope?.projectTrusted ? readScope.cwd : undefined);
	const created = api.list().find((s) => s.name === name);
	if (!created) throw new NshHostError("WRITE_FAILED", "MCP server verification failed");
	return formatMcpEntry(created);
}

function applyTransportAndFieldPatch(
	current: Record<string, unknown>,
	patch: McpServerInput,
	requestedTransport: "https" | "stdio" | undefined,
): Record<string, unknown> {
	const next: Record<string, unknown> = { ...current };
	if (patch.enabled !== undefined) {
		if (typeof patch.enabled !== "boolean") {
			throw new NshHostError("INVALID_ARGS", "Expected boolean enabled");
		}
		next.enabled = patch.enabled;
	}
	if (patch.exposure !== undefined) next.exposure = validateExposure(patch.exposure);
	applyCommonFields(next, patch);

	const isSwitchToHttps =
		requestedTransport === "https" || (patch.url !== undefined && requestedTransport !== "stdio");
	const isSwitchToStdio =
		requestedTransport === "stdio" || (patch.command !== undefined && requestedTransport !== "https");

	if (isSwitchToHttps) {
		next.url = validateHttpsUrl(patch.url ?? current.url, { allowLoopback: true });
		clearStdioFields(next);
	} else if (isSwitchToStdio) {
		next.command = validateStdioCommand(patch.command ?? current.command);
		clearHttpFields(next);
	}

	if (typeof next.url === "string") {
		if (patch.headers !== undefined) {
			const headers = validateHttpHeadersPatch(patch.headers, asStringMap(next.headers));
			if (headers) next.headers = headers;
			else delete next.headers;
		}
		return next;
	}
	if (patch.args !== undefined) next.args = validateStdioArgs(patch.args);
	if (patch.env !== undefined) {
		const env = validateStdioEnvPatch(patch.env, asStringMap(next.env));
		if (env) next.env = env;
		else delete next.env;
	}
	if (patch.cwd !== undefined) {
		const stdioCwd = validateStdioCwd(patch.cwd);
		if (stdioCwd) next.cwd = stdioCwd;
		else delete next.cwd;
	}
	return next;
}

export async function updateMcpServerStructured(
	agentDir: string,
	rawName: unknown,
	rawPatch: unknown,
	crudScope?: McpCrudScope,
): Promise<McpServerView> {
	const name = validateMcpName(rawName);
	if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
		throw new NshHostError("INVALID_ARGS", "Expected MCP server patch object");
	}
	const patch = rawPatch as McpServerInput;
	const readScope =
		crudScope?.cwd !== undefined
			? { cwd: crudScope.cwd, projectTrusted: Boolean(crudScope.projectTrusted) }
			: undefined;
	const api = mcpSettings(agentDir, readScope);
	const existing = api.list().find((s) => s.name === name);
	if (!existing) throw new NshHostError("NOT_FOUND", `Unknown MCP server: ${name}`);

	const effectiveScope =
		crudScope?.scope ?? (existing.scope === "project" || existing.override ? "project" : "global");
	const { target } = resolveWriteTarget(agentDir, { ...crudScope, scope: effectiveScope });
	const requestedTransport = normalizeTransport(patch.transport);
	if (
		(patch.url !== undefined && patch.command !== undefined) ||
		(requestedTransport === "https" && patch.command !== undefined) ||
		(requestedTransport === "stdio" && patch.url !== undefined)
	) {
		throw new NshHostError("INVALID_ARGS", "Conflicting MCP transport fields");
	}

	const isOverrideOnlyPatch = Object.entries(patch).every(
		([k, v]) => v === undefined || k === "enabled" || k === "exposure" || k === "scope" || k === "projectCwd",
	);
	let nextEnabled = existing.config.enabled !== false;
	await updateMcpJson(target, (servers) => {
		const rawCurrent = servers[name];
		let current: Record<string, unknown>;
		if (rawCurrent && typeof rawCurrent === "object" && !Array.isArray(rawCurrent)) {
			current = rawCurrent as Record<string, unknown>;
		} else if (target.scope === "project" && isOverrideOnlyPatch) {
			// Create a minimal project override stub without copying global plaintext secrets into .pi/mcp.json.
			current = {};
		} else {
			throw new NshHostError("NOT_FOUND", `MCP server "${name}" is not defined in ${target.scope} config`);
		}
		const next = applyTransportAndFieldPatch(current, patch, requestedTransport);
		nextEnabled = next.enabled !== false;
		return { ...servers, [name]: next };
	});

	if (nextEnabled) {
		ensureBuiltinMcpEnabled(agentDir, readScope?.projectTrusted ? readScope.cwd : undefined);
	}
	const verifyApi = target.scope === "global" ? mcpSettings(agentDir) : api;
	const updated = verifyApi.list().find((s) => s.name === name);
	if (!updated) throw new NshHostError("WRITE_FAILED", "MCP server update verification failed");
	return formatMcpEntry(updated);
}

export async function removeMcpServerStructured(
	agentDir: string,
	rawName: unknown,
	crudScope?: McpCrudScope,
): Promise<{ id: string; scope: "global" | "project"; clearedOAuth: boolean }> {
	const name = validateMcpName(rawName);
	const readScope =
		crudScope?.cwd !== undefined
			? { cwd: crudScope.cwd, projectTrusted: Boolean(crudScope.projectTrusted) }
			: undefined;
	const api = mcpSettings(agentDir, readScope);
	const existing = api.list().find((s) => s.name === name);
	if (!existing) throw new NshHostError("NOT_FOUND", `Unknown MCP server: ${name}`);

	const wantsProject =
		crudScope?.scope === "project" ||
		(crudScope?.scope === undefined &&
			Boolean(readScope?.projectTrusted) &&
			(existing.scope === "project" || Boolean(existing.override)));
	if (!wantsProject && (existing.scope === "project" || existing.override)) {
		throw new NshHostError("INVALID_ARGS", "Project MCP servers are edited in .pi/mcp.json");
	}
	const { target } = resolveWriteTarget(agentDir, {
		...crudScope,
		scope: wantsProject ? "project" : "global",
	});
	const { removed, previous } = await removeMcpServerInJson(target, name);
	if (!removed) throw new NshHostError("NOT_FOUND", `Unknown MCP server: ${name}`);
	const serverUrl =
		(previous && typeof previous.url === "string" ? previous.url : undefined) ??
		("url" in existing.config && typeof existing.config.url === "string" ? existing.config.url : undefined);
	const clearedOAuth = await clearMcpOAuthCredentials(agentDir, name, serverUrl);
	return { id: name, scope: target.scope, clearedOAuth };
}
