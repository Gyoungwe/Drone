import type * as Proto from "@gyoungwe/drone-contracts";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { NshHostError } from "../nsh-host/types";
import { rewriteAndAssertExternalSidecarHtml } from "./html-rewriter";
import { type SidecarThemeTokens, sanitizeThemeVariables } from "./preload-bridge";

const [MAX_MSG_LEN, MAX_LINK_LEN] = [8_192, 2_048];
const UNNONCED_SCRIPT_RE = /<script(?![^>]*\bnonce\s*=)[^>]*>/iu;

export type McpAppToolMeta = {
	readonly name: string;
	readonly readOnlyHint?: boolean;
	readonly destructiveHint?: boolean;
	readonly requiresWriteApproval?: boolean;
};
export type McpAppToolApprovalContext = {
	readonly instanceId: string;
	readonly serverName: string;
	readonly toolName: string;
	readonly resourceUri: string;
	readonly arguments: Readonly<Record<string, unknown>>;
	readonly sessionId?: string;
};
export type McpAppOpenLinkApprovalContext = {
	readonly instanceId: string;
	readonly serverName: string;
	readonly resourceUri: string;
	readonly url: string;
	readonly sessionId?: string;
};

export const FORBIDDEN_MCP_APP_HOST_TOOLS: ReadonlySet<string> = new Set(
	"bash,write,edit,read,direct_job,credential_grant,request_credential_grant,harness_apply_override,harness_reset,ui_apply_customization,ui_reset_customization,ui_import_view,eval".split(
		",",
	),
);

export const mcpAppRpcOk = (id: string | number | null, result: unknown): Proto.McpAppJsonRpcResponse => ({
	jsonrpc: "2.0",
	id,
	result,
});

export const mcpAppRpcErr = (
	id: string | number | null,
	code: number,
	message: string,
): Proto.McpAppJsonRpcResponse => ({
	jsonrpc: "2.0",
	id,
	error: { code, message },
});

/** Rewrite MCP App HTML via O(n) fail-closed scanner and inject sanitized dual-theme CSS variables. */
export function renderMcpAppHtml(
	rawHtml: string,
	options: { readonly nonce: string; readonly theme: SidecarThemeTokens },
): { readonly html: string; readonly strippedTagCount: number; readonly rewrittenPdfjsCount: number } {
	const rewritten = rewriteAndAssertExternalSidecarHtml(rawHtml, {
		nonce: options.nonce,
		injectPreload: true,
	});
	if (UNNONCED_SCRIPT_RE.test(rewritten.html)) {
		throw new NshHostError("SECURITY_ERROR", "Un-nonced script tag detected after MCP App rewrite");
	}
	const cssBody = Object.entries(sanitizeThemeVariables(options.theme.variables))
		.map(([k, v]) => `${k}:${v}`)
		.join(";");
	const style = cssBody ? `<style>:root{${cssBody}}</style>` : "";
	const html = style
		? /<head\b[^>]*>/iu.test(rewritten.html)
			? rewritten.html.replace(/<head\b[^>]*>/iu, (m) => `${m}\n${style}`)
			: `${style}\n${rewritten.html}`
		: rewritten.html;
	return {
		html,
		strippedTagCount: rewritten.strippedTagCount,
		rewrittenPdfjsCount: rewritten.rewrittenPdfjsCount,
	};
}

export function validateMcpAppHttpsLink(raw: unknown): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed || trimmed.length > MAX_LINK_LEN || hasControlChar(trimmed, { includeLineSeparators: true })) {
		throw new NshHostError("INVALID_PARAMS", "Invalid link URL");
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new NshHostError("INVALID_PARAMS", "Malformed link URL");
	}
	if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
		throw new NshHostError("FORBIDDEN", "Only credential-free https:// links are allowed");
	}
	return parsed.toString();
}

export function cleanMcpAppBridgeText(raw: unknown, field: string): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed || trimmed.length > MAX_MSG_LEN || hasControlChar(trimmed, { includeLineSeparators: false })) {
		throw new NshHostError("INVALID_PARAMS", `${field} is empty, oversized, or contains control characters`);
	}
	return trimmed;
}
