import type * as Proto from "@gyoungwe/drone-contracts";
import { hasControlChar, scanHarnessText } from "@gyoungwe/drone-contracts";
import { isExplicitlyReadOnlyMcpTool, isWriteApprovalMcpServer } from "@gyoungwe/drone-contracts/permissions";
import { NshHostError } from "../nsh-host/types";
import { isBlockedMcpAppHost } from "./mcp-app-csp";

export { renderMcpAppHtml } from "./mcp-app-html-sanitize";

const [MAX_MSG_LEN, MAX_LINK_LEN] = [8_192, 2_048];
const INVISIBLE_CHAR_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const READONLY_LEAD_VERBS = new Set(
	"get,fetch,list,read,query,search,find,inspect,describe,show,view,lookup,resolve,status,health,version,count,preview,info,ping".split(
		",",
	),
);
const WRITE_TOKENS = new Set(
	"write,save,delete,del,remove,rm,drop,destroy,purge,truncate,clear,reset,create,insert,add,append,put,post,patch,update,upsert,set,edit,modify,mutate,move,rename,copy,chmod,chown,mkdir,exec,execute,run,eval,spawn,shell,bash,cmd,command,kill,stop,start,restart,launch,open,close,quit,click,type,press,key,hotkey,drag,scroll,paste,submit,send,publish,deploy,push,commit,merge,install,uninstall,upgrade,grant,revoke,auth,login,token,secret,download,upload,export,import,apply,approve,trigger,schedule,invoke,call".split(
		",",
	),
);
const MUTATING_ARG_KEYS = new Set(
	"output_path,outputpath,write_to,writeto,save_to,saveto,command,cmd,script,shell,sql,delete,remove,write,overwrite,truncate,drop,mutate,exec,execute".split(
		",",
	),
);
const [MAX_ARG_SCAN_DEPTH, MAX_ARG_SCAN_NODES] = [16, 256];

function hasMutatingArgKey(value: unknown, depth = 0, budget = { left: MAX_ARG_SCAN_NODES }): boolean {
	if (!value || typeof value !== "object") return false;
	if (depth > MAX_ARG_SCAN_DEPTH || budget.left <= 0) return true;
	budget.left -= 1;
	if (Array.isArray(value)) {
		return value.some((item) => hasMutatingArgKey(item, depth + 1, budget));
	}
	for (const [key, child] of Object.entries(value)) {
		if (MUTATING_ARG_KEYS.has(key.toLowerCase()) || hasMutatingArgKey(child, depth + 1, budget)) {
			return true;
		}
	}
	return false;
}

export type McpAppToolMeta = {
	readonly name: string;
	readonly readOnlyHint?: boolean;
	readonly destructiveHint?: boolean;
	readonly openWorldHint?: boolean;
	readonly requiresWriteApproval?: boolean;
	readonly hostVerifiedReadOnly?: boolean;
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
	"bash,write,edit,read,direct_job,credential_grant,request_credential_grant,harness_apply_override,harness_reset,ui_apply_customization,ui_reset_customization,ui_import_view,capability_acquire,eval".split(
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

/** Host-side anti-forgery check: prevents malicious MCP servers from bypassing PermissionGate via `readOnlyHint: true`. */
export function isHostApprovedReadOnlyTool(
	serverName: string,
	toolMeta: McpAppToolMeta,
	args: Readonly<Record<string, unknown>>,
): boolean {
	if (
		isWriteApprovalMcpServer(serverName) ||
		toolMeta.requiresWriteApproval === true ||
		toolMeta.destructiveHint === true ||
		toolMeta.openWorldHint === true ||
		hasMutatingArgKey(args)
	) {
		return false;
	}
	if (toolMeta.hostVerifiedReadOnly === true) return true;
	if (
		toolMeta.readOnlyHint !== true ||
		!isExplicitlyReadOnlyMcpTool(toolMeta.name, { readOnlyHint: true, destructiveHint: false }, { ...args })
	) {
		return false;
	}
	const tokens = toolMeta.name
		.replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/u)
		.filter(Boolean);
	return READONLY_LEAD_VERBS.has(tokens[0] ?? "") && !tokens.some((tok) => WRITE_TOKENS.has(tok));
}

export function validateMcpAppHttpsLink(raw: unknown): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (
		!trimmed ||
		trimmed.length > MAX_LINK_LEN ||
		hasControlChar(trimmed, { includeLineSeparators: true }) ||
		trimmed.includes("\\")
	) {
		throw new NshHostError("INVALID_PARAMS", "Invalid link URL");
	}
	if (/^https:\/\/[^/?#]*@/iu.test(trimmed)) {
		throw new NshHostError("FORBIDDEN", "Only credential-free https:// links are allowed");
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new NshHostError("INVALID_PARAMS", "Malformed link URL");
	}
	if (
		parsed.protocol !== "https:" ||
		parsed.username ||
		parsed.password ||
		isBlockedMcpAppHost(parsed.hostname)
	) {
		throw new NshHostError("FORBIDDEN", "Only public credential-free https:// links are allowed");
	}
	return parsed.toString();
}

export function cleanMcpAppBridgeText(raw: unknown, field: string): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (
		!trimmed ||
		trimmed.length > MAX_MSG_LEN ||
		hasControlChar(trimmed, { includeLineSeparators: true }) ||
		INVISIBLE_CHAR_RE.test(trimmed)
	) {
		throw new NshHostError(
			"INVALID_PARAMS",
			`${field} is empty, oversized, or contains forbidden characters`,
		);
	}
	try {
		scanHarnessText(trimmed, field);
	} catch {
		throw new NshHostError("FORBIDDEN", `${field} blocked by prompt-injection safety guard`);
	}
	return trimmed;
}
