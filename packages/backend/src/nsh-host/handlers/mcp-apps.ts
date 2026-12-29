import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import type * as Proto from "@gyoungwe/drone-contracts";
import { assertNoForbiddenKeys, hasControlChar } from "@gyoungwe/drone-contracts";
import {
	type McpResourceReader,
	parseMcpAppDeclaredCsp,
	readLazyMcpAppResource,
	validateMcpAppResourceUri,
} from "../../mcp/mcp-lazy-resources";
import {
	McpAppBridgeSession,
	type McpAppOpenLinkApprovalContext,
	type McpAppToolApprovalContext,
	type McpAppToolMeta,
} from "../../sidecars/mcp-app-bridge";
import { buildSidecarThemeTokens } from "../../sidecars/preload-bridge";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { redactUiErrorPaths, resolveHostSafeModeStatus } from "./ui-overrides";

const [MAX_APPROVE_DOMAINS, MAX_MCP_APP_SESSIONS, DEFAULT_CONFIRM_TIMEOUT_MS] = [64, 16, 120_000];
const OPEN_KEYS = "serverName,resourceUri,cwd,sessionId,themeMode,offlineMode,declaredCsp".split(",");

export interface McpAppsHandlerDeps {
	readonly readResource?: McpResourceReader;
	readonly listServerTools?: (
		server: string,
	) => Promise<readonly McpAppToolMeta[]> | readonly McpAppToolMeta[];
	readonly callServerTool?: (
		server: string,
		tool: string,
		args: Readonly<Record<string, unknown>>,
	) => Promise<unknown>;
	readonly confirmToolCall?: (ctx: McpAppToolApprovalContext) => Promise<boolean>;
	readonly confirmOpenLink?: (ctx: McpAppOpenLinkApprovalContext) => Promise<boolean>;
	readonly confirmTimeoutMs?: number;
	readonly hostAllowedDomains?: readonly string[];
	readonly requireApprovalForAllTools?: boolean;
	readonly onUiMessage?: (payload: { instanceId: string; role: string; text: string }) => void;
	readonly onModelContextUpdate?: (payload: { instanceId: string; context: string }) => void;
}

type ActiveSessionEntry = { readonly bridge: McpAppBridgeSession; readonly abort: AbortController };

const mapErr = (err: unknown): never => {
	if (err instanceof NshHostError) throw new NshHostError(err.code, redactUiErrorPaths(err.message));
	throw new NshHostError(
		"INVALID_PARAMS",
		redactUiErrorPaths(err instanceof Error ? err.message : String(err)),
	);
};

function assertNotSafeMode(ctx: NshHostContext): void {
	if (resolveHostSafeModeStatus(ctx).active) {
		throw new NshHostError("SAFE_MODE_ACTIVE", "MCP Apps are disabled in Safe Mode");
	}
}

function strictObj(raw: unknown, keys: readonly string[]): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_PARAMS", "Expected an object parameter");
	assertNoForbiddenKeys(raw, "params");
	const allowed = new Set(keys);
	for (const k of Object.keys(raw as Record<string, unknown>)) {
		if (!allowed.has(k)) throw new NshHostError("INVALID_PARAMS", `Unexpected parameter: ${k}`);
	}
	return raw as Record<string, unknown>;
}

function reqStr(raw: unknown, field: string): string {
	if (typeof raw !== "string" || !raw.trim() || hasControlChar(raw, { includeLineSeparators: true })) {
		throw new NshHostError("INVALID_PARAMS", `${field} must be a non-empty string`);
	}
	return raw.trim();
}

async function confirmViaGate(
	ctx: NshHostContext,
	sessionId: string | undefined,
	instanceId: string,
	title: string,
	message: string,
	extra: { mcpServer: string; mcpTool?: string; mcpReadOnly?: boolean },
	opts: { readonly timeoutMs: number; readonly parentSignal?: AbortSignal },
): Promise<boolean> {
	const approvals = ctx.backend.approvals;
	if (!approvals) return false;
	const existing = sessionId ? approvals.getGate(sessionId) : undefined;
	const gateKey = `mcp-app:${instanceId}:${randomBytes(8).toString("hex")}`;
	const gate = existing ?? approvals.createGate();
	if (!existing) {
		gate.bindSession(sessionId ?? gateKey);
		approvals.register(gateKey, gate);
	}
	const controller = new AbortController();
	const onParentAbort = () => controller.abort();
	if (opts.parentSignal?.aborted) controller.abort();
	else opts.parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
	timer.unref?.();
	try {
		return await gate.confirm(
			title,
			message,
			{ kind: "other", explicit: true, sessionOnly: true, ...extra },
			controller.signal,
		);
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
		opts.parentSignal?.removeEventListener("abort", onParentAbort);
		if (!existing) approvals.remove(gateKey);
	}
}

function parseOpenParams(raw: unknown) {
	const p = strictObj(raw, OPEN_KEYS) as Partial<Proto.McpAppsOpenParams>;
	const [serverName, resourceUri] = [
		reqStr(p.serverName, "serverName"),
		validateMcpAppResourceUri(p.resourceUri),
	];
	if (
		p.cwd !== undefined &&
		(typeof p.cwd !== "string" ||
			hasControlChar(p.cwd, { includeLineSeparators: true }) ||
			!isAbsolute(p.cwd))
	) {
		throw new NshHostError("INVALID_PARAMS", "cwd must be an absolute path string");
	}
	if (p.themeMode !== undefined && p.themeMode !== "warm" && p.themeMode !== "glass") {
		throw new NshHostError("INVALID_PARAMS", "themeMode must be 'warm' or 'glass'");
	}
	if (p.offlineMode !== undefined && typeof p.offlineMode !== "boolean") {
		throw new NshHostError("INVALID_PARAMS", "offlineMode must be a boolean");
	}
	return {
		serverName,
		resourceUri,
		cwd: p.cwd,
		sessionId: p.sessionId !== undefined ? reqStr(p.sessionId, "sessionId") : undefined,
		themeMode: p.themeMode,
		offlineMode: p.offlineMode,
		declaredCsp: parseMcpAppDeclaredCsp(p.declaredCsp),
	};
}

function buildConfirmers(ctx: NshHostContext, deps: McpAppsHandlerDeps, parentSignal: AbortSignal) {
	const timeoutMs = deps.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
	const confirmToolCall =
		deps.confirmToolCall ??
		((i: McpAppToolApprovalContext) =>
			confirmViaGate(
				ctx,
				i.sessionId,
				i.instanceId,
				`MCP App 工具写入确认: ${i.serverName}/${i.toolName}`,
				`视图 ${i.resourceUri} 请求调用 ${i.serverName} 的写/副作用工具 ${i.toolName}`,
				{ mcpServer: i.serverName, mcpTool: i.toolName, mcpReadOnly: false },
				{ timeoutMs, parentSignal },
			));
	const confirmOpenLink =
		deps.confirmOpenLink ??
		((i: McpAppOpenLinkApprovalContext) =>
			confirmViaGate(
				ctx,
				i.sessionId,
				i.instanceId,
				`MCP App 外链确认: ${i.serverName}`,
				`视图 ${i.resourceUri} 请求打开外部链接 ${i.url}`,
				{ mcpServer: i.serverName },
				{ timeoutMs, parentSignal },
			));
	return { confirmToolCall, confirmOpenLink };
}

async function openSession(
	ctx: NshHostContext,
	deps: McpAppsHandlerDeps | undefined,
	sessions: Map<string, ActiveSessionEntry>,
	pendingOpens: Set<symbol>,
	raw: unknown,
): Promise<Proto.McpAppSessionDto> {
	assertNotSafeMode(ctx);
	if (sessions.size + pendingOpens.size >= MAX_MCP_APP_SESSIONS) {
		throw new NshHostError("INVALID_STATE", "Maximum concurrent MCP App sessions reached");
	}
	const p = parseOpenParams(raw);
	if (!deps?.readResource)
		throw new NshHostError("MCP_RESOURCE_UNAVAILABLE", "No MCP resource reader is configured");
	const slot = Symbol("mcp-app-open");
	pendingOpens.add(slot);
	try {
		const loaded = await readLazyMcpAppResource({
			serverName: p.serverName,
			resourceUri: p.resourceUri,
			reader: deps.readResource,
			declaredCsp: p.declaredCsp,
		});
		const sessionAbort = new AbortController();
		const { confirmToolCall, confirmOpenLink } = buildConfirmers(ctx, deps, sessionAbort.signal);
		const bridge = new McpAppBridgeSession({
			serverName: p.serverName,
			resourceUri: loaded.resourceUri,
			rawHtml: loaded.html,
			declaredCsp: loaded.csp,
			hostAllowedDomains: deps.hostAllowedDomains,
			offlineMode: p.offlineMode,
			requireApprovalForAllTools: deps.requireApprovalForAllTools,
			theme: buildSidecarThemeTokens(p.themeMode),
			projectCwd: p.cwd,
			sessionId: p.sessionId,
			allowedTools: deps.listServerTools ? await deps.listServerTools(p.serverName) : [],
			callServerTool:
				deps.callServerTool ??
				(() => Promise.reject(new NshHostError("MCP_TOOL_UNAVAILABLE", "MCP tool executor unavailable"))),
			confirmToolCall,
			confirmOpenLink,
			onUiMessage: deps.onUiMessage,
			onModelContextUpdate: deps.onModelContextUpdate,
		});
		const dto = await bridge.start();
		sessions.set(bridge.instanceId, { bridge, abort: sessionAbort });
		return dto;
	} finally {
		pendingOpens.delete(slot);
	}
}

export function createMcpAppsHandlers(
	ctx: NshHostContext,
	deps?: McpAppsHandlerDeps,
): Record<string, RpcHandler> {
	const sessions = new Map<string, ActiveSessionEntry>();
	const pendingOpens = new Set<symbol>();
	ctx.onClose?.(() => {
		for (const entry of sessions.values()) {
			entry.abort.abort();
			void entry.bridge.stop();
		}
		sessions.clear();
	});
	const requireSession = (id: string) => {
		const entry = sessions.get(id);
		if (!entry) throw new NshHostError("NOT_FOUND", `MCP App session not found: ${id}`);
		return entry.bridge;
	};
	const wrap = <T>(fn: () => Promise<T> | T): Promise<T> => Promise.resolve().then(fn).catch(mapErr);

	return {
		"mcpApps.open": (raw) => wrap(() => openSession(ctx, deps, sessions, pendingOpens, raw)),
		"mcpApps.approveDomains": (raw) =>
			wrap(() => {
				assertNotSafeMode(ctx);
				const p = strictObj(raw, ["instanceId", "domains"]) as Partial<Proto.McpAppsApproveDomainsParams>;
				const instanceId = reqStr(p.instanceId, "instanceId");
				if (
					!Array.isArray(p.domains) ||
					p.domains.length > MAX_APPROVE_DOMAINS ||
					p.domains.some((d) => typeof d !== "string")
				) {
					throw new NshHostError("INVALID_PARAMS", "domains must be a bounded string array");
				}
				const res = requireSession(instanceId).approveDomains(p.domains);
				return {
					instanceId,
					approvedDomains: [...new Set([...res.approvedConnectDomains, ...res.approvedResourceDomains])],
					pendingApprovalDomains: res.pendingApprovalDomains,
					rejectedDomains: res.rejectedDomains,
					cspHeader: res.cspHeader,
				};
			}),
		"mcpApps.callBridge": (raw) =>
			wrap(async () => {
				assertNotSafeMode(ctx);
				const p = strictObj(raw, [
					"instanceId",
					"origin",
					"bridgeToken",
					"message",
				]) as Partial<Proto.McpAppsCallBridgeParams>;
				if (!p.message || typeof p.message !== "object" || Array.isArray(p.message)) {
					throw new NshHostError("INVALID_PARAMS", "message must be a JSON-RPC object");
				}
				return requireSession(reqStr(p.instanceId, "instanceId")).handleJsonRpc({
					origin: reqStr(p.origin, "origin"),
					bridgeToken: reqStr(p.bridgeToken, "bridgeToken"),
					message: p.message as Proto.McpAppJsonRpcRequest,
				});
			}),
		"mcpApps.close": (raw) =>
			wrap(async () => {
				const instanceId = reqStr(strictObj(raw, ["instanceId"]).instanceId, "instanceId");
				const entry = sessions.get(instanceId);
				if (!entry) return { ok: true as const, instanceId, closed: false };
				sessions.delete(instanceId);
				entry.abort.abort();
				await entry.bridge.stop();
				return { ok: true as const, instanceId, closed: true };
			}),
	};
}
