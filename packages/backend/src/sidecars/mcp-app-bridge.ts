import { randomBytes } from "node:crypto";
import type * as Proto from "@gyoungwe/drone-contracts";
import { assertNoForbiddenKeys, hasControlChar } from "@gyoungwe/drone-contracts";
import { NshHostError } from "../nsh-host/types";
import { ArtifactAccessRegistry } from "./artifact-access";
import * as csp from "./mcp-app-csp";
import {
	cleanMcpAppBridgeText,
	FORBIDDEN_MCP_APP_HOST_TOOLS,
	mcpAppRpcErr,
	mcpAppRpcOk,
	renderMcpAppHtml,
	validateMcpAppHttpsLink,
} from "./mcp-app-sanitize";
import { buildSidecarThemeTokens, type SidecarThemeTokens } from "./preload-bridge";
import { SidecarSecurityProxy } from "./security-proxy";
import { generateOpaqueInstanceId, timingSafeEqualUtf8 } from "./session-ticket";

export {
	type McpAppOpenLinkApprovalContext,
	type McpAppToolApprovalContext,
	type McpAppToolMeta,
	renderMcpAppHtml,
} from "./mcp-app-sanitize";

import type {
	McpAppOpenLinkApprovalContext,
	McpAppToolApprovalContext,
	McpAppToolMeta,
} from "./mcp-app-sanitize";
export interface McpAppBridgeOptions {
	readonly serverName: string;
	readonly resourceUri: string;
	readonly rawHtml: string;
	readonly declaredCsp?: Proto.McpAppDeclaredCspDto;
	readonly hostAllowedDomains?: readonly string[];
	readonly initialApprovedDomains?: readonly string[];
	readonly offlineMode?: boolean;
	readonly theme?: SidecarThemeTokens;
	readonly projectCwd?: string;
	readonly sessionId?: string;
	readonly allowedTools: readonly McpAppToolMeta[];
	readonly callServerTool: (
		server: string,
		tool: string,
		args: Readonly<Record<string, unknown>>,
	) => Promise<unknown>;
	readonly confirmToolCall?: (ctx: McpAppToolApprovalContext) => Promise<boolean>;
	readonly confirmOpenLink?: (ctx: McpAppOpenLinkApprovalContext) => Promise<boolean>;
	readonly onUiMessage?: (payload: { instanceId: string; role: string; text: string }) => void;
	readonly onModelContextUpdate?: (payload: { instanceId: string; context: string }) => void;
}

/** Isolated SEP-1865 MCP App session backed by `SidecarSecurityProxy` and strict JSON-RPC 2.0 gating. */
export class McpAppBridgeSession {
	readonly instanceId = generateOpaqueInstanceId();
	readonly panelKey = `sidecar:${this.instanceId}`;
	readonly serverName: string;
	readonly resourceUri: string;
	readonly bridgeToken = randomBytes(32).toString("base64url");
	readonly proxy: SidecarSecurityProxy;
	private readonly approved = new Set<string>();
	private readonly tools = new Map<string, McpAppToolMeta>();
	private readonly theme: SidecarThemeTokens;
	private closed = false;

	constructor(private readonly options: McpAppBridgeOptions) {
		[this.serverName, this.resourceUri] = [options.serverName, options.resourceUri];
		this.theme = options.theme ?? buildSidecarThemeTokens("warm-alabaster");
		for (const d of options.initialApprovedDomains ?? []) {
			const v = csp.validateMcpAppExternalOrigin(d);
			if (v.ok) this.approved.add(v.origin);
		}
		for (const t of options.allowedTools) {
			if (!FORBIDDEN_MCP_APP_HOST_TOOLS.has(t.name.toLowerCase())) this.tools.set(t.name, t);
		}
		this.proxy = new SidecarSecurityProxy({
			instanceId: this.instanceId,
			viewId: `mcp-app:${this.serverName}`,
			projectCwd: options.projectCwd,
			theme: this.theme,
			artifactRegistry: new ArtifactAccessRegistry(),
			getState: () => ({ serverName: this.serverName, resourceUri: this.resourceUri }),
			renderCustomRoot: ({ nonce, theme }) => ({
				html: renderMcpAppHtml(this.options.rawHtml, { nonce, theme }).html,
				headers: csp.buildMcpAppSecurityHeaders({ nonce, policy: this.evaluateCsp() }),
			}),
		});
	}

	async start(): Promise<Proto.McpAppSessionDto> {
		if (this.closed) throw new NshHostError("INVALID_STATE", "MCP App session is closed");
		await this.proxy.start();
		const issued = this.proxy.issueBootstrapTicket();
		return this.buildStatusDto({
			bootstrapTicket: issued.ticket,
			csrfToken: issued.csrfToken,
			bridgeToken: this.bridgeToken,
		});
	}
	async stop(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await this.proxy.stop();
	}
	evaluateCsp(): csp.EvaluatedMcpAppCspPolicy {
		return csp.evaluateMcpAppCspPolicy({
			declared: this.options.declaredCsp,
			hostAllowedDomains: this.options.hostAllowedDomains,
			userApprovedDomains: [...this.approved],
			offlineMode: this.options.offlineMode,
		});
	}
	approveDomains(domains: readonly string[]) {
		for (const d of domains) {
			const v = csp.validateMcpAppExternalOrigin(d);
			if (v.ok) this.approved.add(v.origin);
		}
		const policy = this.evaluateCsp();
		return { ...policy, cspHeader: csp.buildMcpAppCspHeader({ nonce: "preview00", policy }) };
	}
	buildStatusDto(secrets?: {
		bootstrapTicket?: string;
		csrfToken?: string;
		bridgeToken?: string;
	}): Proto.McpAppSessionDto {
		const policy = this.evaluateCsp();
		return {
			instanceId: this.instanceId,
			panelKey: this.panelKey,
			serverName: this.serverName,
			resourceUri: this.resourceUri,
			state: this.closed ? "closed" : "running",
			url: this.proxy.bootstrapUrl,
			origin: this.proxy.expectedOrigin,
			...(secrets?.bootstrapTicket ? { bootstrapTicket: secrets.bootstrapTicket } : {}),
			...(secrets?.csrfToken ? { csrfToken: secrets.csrfToken } : {}),
			...(secrets?.bridgeToken ? { bridgeToken: secrets.bridgeToken } : {}),
			approvedDomains: [...new Set([...policy.approvedConnectDomains, ...policy.approvedResourceDomains])],
			pendingApprovalDomains: policy.pendingApprovalDomains,
			rejectedDomains: policy.rejectedDomains,
			offlineMode: Boolean(this.options.offlineMode),
		};
	}

	async handleJsonRpc(input: { origin: string; bridgeToken: string; message: Proto.McpAppJsonRpcRequest }) {
		const id = input.message?.id ?? null;
		if (this.closed || !this.proxy.isListening) return mcpAppRpcErr(id, -32000, "MCP App session is closed");
		if (
			input.origin !== this.proxy.expectedOrigin ||
			!input.bridgeToken ||
			!timingSafeEqualUtf8(input.bridgeToken, this.bridgeToken)
		) {
			return mcpAppRpcErr(id, -32001, "Unauthorized bridge origin or capability token");
		}
		assertNoForbiddenKeys(input.message, "rpcMessage");
		if (input.message.jsonrpc !== "2.0" || typeof input.message.method !== "string") {
			return mcpAppRpcErr(id, -32600, "Invalid JSON-RPC 2.0 request");
		}
		const params = (input.message.params ?? {}) as Record<string, unknown>;
		assertNoForbiddenKeys(params, "rpcParams");
		try {
			return await this.dispatchMethod(id, input.message.method, params);
		} catch (err) {
			const code = err instanceof NshHostError && err.code === "FORBIDDEN" ? -32003 : -32602;
			return mcpAppRpcErr(id, code, err instanceof Error ? err.message : String(err));
		}
	}

	private async dispatchMethod(
		id: string | number | null,
		method: string,
		params: Readonly<Record<string, unknown>>,
	) {
		if (method === "ping") return mcpAppRpcOk(id, {});
		if (method === "ui/notifications/initialized") return mcpAppRpcOk(id, { acknowledged: true });
		if (method === "ui/initialize") {
			return mcpAppRpcOk(id, {
				protocolVersion: "2026-01-26",
				hostInfo: { name: "Drone", version: "1.0.0" },
				hostCapabilities: { openLinks: {}, serverTools: { listChanged: false } },
				hostContext: {
					theme: this.theme.preset,
					styles: { variables: this.theme.variables },
					serverName: this.serverName,
					resourceUri: this.resourceUri,
				},
			});
		}
		if (method === "ui/message") {
			this.options.onUiMessage?.({
				instanceId: this.instanceId,
				role: params.role === "user" ? "user" : "assistant",
				text: cleanMcpAppBridgeText(params.content ?? params.text, "text"),
			});
			return mcpAppRpcOk(id, { accepted: true });
		}
		if (method === "ui/update-model-context") {
			this.options.onModelContextUpdate?.({
				instanceId: this.instanceId,
				context: cleanMcpAppBridgeText(params.content ?? params.context, "context"),
			});
			return mcpAppRpcOk(id, { updated: true });
		}
		if (method === "ui/open-link") {
			const url = validateMcpAppHttpsLink(params.url);
			const ok =
				(await this.options.confirmOpenLink?.({
					instanceId: this.instanceId,
					serverName: this.serverName,
					resourceUri: this.resourceUri,
					url,
					sessionId: this.options.sessionId,
				})) === true;
			return ok
				? mcpAppRpcOk(id, { opened: true, url })
				: mcpAppRpcErr(id, -32003, "Host denied ui/open-link");
		}
		return method === "tools/call"
			? this.handleToolsCall(id, params)
			: mcpAppRpcErr(id, -32601, `Unsupported MCP App method: ${method}`);
	}

	private async handleToolsCall(id: string | number | null, params: Readonly<Record<string, unknown>>) {
		const rawName = typeof params.name === "string" ? params.name.trim() : "";
		if (!rawName || hasControlChar(rawName, { includeLineSeparators: true })) {
			return mcpAppRpcErr(id, -32602, "Tool name is required");
		}
		if (params.server !== undefined && params.server !== this.serverName) {
			return mcpAppRpcErr(id, -32003, "Cross-server tool call is forbidden");
		}
		if (FORBIDDEN_MCP_APP_HOST_TOOLS.has(rawName.toLowerCase())) {
			return mcpAppRpcErr(id, -32003, `Host tool "${rawName}" is forbidden from MCP App views`);
		}
		const toolMeta = this.tools.get(rawName);
		if (!toolMeta)
			return mcpAppRpcErr(id, -32003, `Tool "${rawName}" is not exposed by "${this.serverName}"`);
		const rawArgs = params.arguments ?? {};
		if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
			return mcpAppRpcErr(id, -32602, "Tool arguments must be a JSON object");
		}
		assertNoForbiddenKeys(rawArgs, "toolArguments");
		const safeArgs = rawArgs as Record<string, unknown>;
		const isReadOnly =
			toolMeta.readOnlyHint === true &&
			toolMeta.destructiveHint !== true &&
			toolMeta.requiresWriteApproval !== true;
		if (!isReadOnly) {
			const ok = this.options.confirmToolCall
				? await this.options.confirmToolCall({
						instanceId: this.instanceId,
						serverName: this.serverName,
						toolName: rawName,
						resourceUri: this.resourceUri,
						arguments: safeArgs,
						sessionId: this.options.sessionId,
					})
				: false;
			if (!ok) return mcpAppRpcErr(id, -32003, `PermissionGate denied tool call "${rawName}"`);
		}
		return mcpAppRpcOk(id, await this.options.callServerTool(this.serverName, rawName, safeArgs));
	}
}
