import { assertNoForbiddenKeys, hasControlChar, type McpAppDeclaredCspDto } from "@gyoungwe/drone-contracts";
import { NshHostError } from "../nsh-host/types";

export const MAX_MCP_APP_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_MCP_APP_URI_LENGTH = 512;
export const DEFAULT_MCP_APP_READ_TIMEOUT_MS = 10_000;

const MAX_CSP_DOMAIN_ENTRIES = 64;
const MAX_BLOB_WHITESPACE_OVERHEAD = 64 * 1024;
const [SERVER_NAME_RE, UI_HOST_RE] = [
	/^[A-Za-z0-9._:@-]{1,128}$/u,
	/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/u,
];
const [ENCODED_TRAVERSAL_RE, DOUBLE_ENCODED_RE, SAFE_BASE64_RE] = [
	/%(?:00|2e|2f|5c)/iu,
	/%25/iu,
	/^[A-Za-z0-9+/=\r\n]+$/u,
];
const CSP_KEYS = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"] as const;

export type McpAppResourceDescriptor = {
	readonly resourceUri: string;
	readonly csp?: McpAppDeclaredCspDto;
	readonly prefersBorder?: boolean;
};
export type McpResourceContentItem = {
	readonly uri?: string;
	readonly mimeType?: string;
	readonly text?: string;
	readonly blob?: string;
	readonly _meta?: Readonly<Record<string, unknown>>;
};
export type McpResourceReadResult = { readonly contents?: readonly McpResourceContentItem[] };
export type McpResourceReader = (
	serverName: string,
	resourceUri: string,
	signal?: AbortSignal,
) => Promise<McpResourceReadResult>;
export type ReadLazyMcpAppResourceOptions = {
	readonly serverName: string;
	readonly resourceUri: string;
	readonly reader: McpResourceReader;
	readonly declaredCsp?: McpAppDeclaredCspDto;
	readonly maxBytes?: number;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
};
export type LoadedMcpAppResource = {
	readonly serverName: string;
	readonly resourceUri: string;
	readonly mimeType: string;
	readonly html: string;
	readonly byteLength: number;
	readonly csp?: McpAppDeclaredCspDto;
};

function asPlainObject(raw: unknown, label: string): Record<string, unknown> | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	assertNoForbiddenKeys(raw, label);
	return raw as Record<string, unknown>;
}

export function parseMcpAppDeclaredCsp(raw: unknown): McpAppDeclaredCspDto | undefined {
	if (raw === undefined || raw === null) return undefined;
	const obj = asPlainObject(raw, "csp");
	if (!obj) throw new NshHostError("INVALID_PARAMS", "_meta.ui.csp must be an object");
	const out: Record<string, readonly string[]> = {};
	for (const key of CSP_KEYS) {
		const val = obj[key];
		if (val === undefined) continue;
		if (
			!Array.isArray(val) ||
			val.length > MAX_CSP_DOMAIN_ENTRIES ||
			val.some((v) => typeof v !== "string")
		) {
			throw new NshHostError("INVALID_PARAMS", `_meta.ui.csp.${key} must be a bounded string array`);
		}
		out[key] = [...val];
	}
	return Object.keys(out).length > 0 ? (out as McpAppDeclaredCspDto) : undefined;
}

function badUri(msg: string): never {
	throw new NshHostError("INVALID_URI", msg);
}

function assertCleanUriSegment(rawSegment: string): void {
	let dec = rawSegment;
	for (let pass = 0; pass < 4; pass += 1) {
		if (ENCODED_TRAVERSAL_RE.test(dec)) badUri("Encoded path traversal is forbidden in resourceUri");
		let next: string;
		try {
			next = decodeURIComponent(dec);
		} catch {
			badUri("Invalid percent-encoding in resourceUri");
		}
		if (
			next.includes("..") ||
			next.includes("\\") ||
			next.includes("//") ||
			hasControlChar(next, { includeLineSeparators: true })
		) {
			badUri("Path traversal is forbidden in resourceUri");
		}
		if (next === dec) break;
		dec = next;
	}
}

/** Validate SEP-1865 `ui://` resource URI; rejects non-ui schemes, credentials, traversal, NUL, and oversize URIs. */
export function validateMcpAppResourceUri(raw: unknown): string {
	const s = typeof raw === "string" ? raw.trim() : "";
	if (
		!s ||
		s.length > MAX_MCP_APP_URI_LENGTH ||
		hasControlChar(s, { includeLineSeparators: true }) ||
		/\s|\\/u.test(s)
	) {
		badUri("resourceUri is empty, oversized, or contains forbidden characters");
	}
	if (!/^ui:\/\//iu.test(s) || ENCODED_TRAVERSAL_RE.test(s) || DOUBLE_ENCODED_RE.test(s)) {
		badUri("resourceUri must use a clean ui:// scheme");
	}
	const rawAuthority = s.slice(5).split(/[/?#]/u)[0] ?? "";
	if (!rawAuthority || rawAuthority.includes("@") || rawAuthority.includes(":")) {
		badUri("Invalid ui:// resourceUri authority");
	}
	let parsed: URL;
	try {
		parsed = new URL(s);
	} catch {
		badUri("Malformed ui:// resourceUri");
	}
	if (
		parsed.protocol !== "ui:" ||
		parsed.username ||
		parsed.password ||
		parsed.port ||
		!UI_HOST_RE.test(parsed.hostname.toLowerCase())
	) {
		badUri("Invalid ui:// resourceUri authority");
	}
	if ((s.slice(5).split(/[?#]/u)[0] ?? "").split("/").includes("..")) badUri("Path traversal is forbidden");
	assertCleanUriSegment(parsed.pathname);
	if (parsed.search) assertCleanUriSegment(parsed.search);
	if (parsed.hash) assertCleanUriSegment(parsed.hash);
	return s;
}

/** Validate MCP App HTML MIME (`text/html` or `text/html;profile=mcp-app`, optional `charset=utf-8`). */
export function isValidMcpAppHtmlMime(mimeType: unknown): boolean {
	if (typeof mimeType !== "string") return false;
	const trimmed = mimeType.trim();
	if (!trimmed || hasControlChar(trimmed, { includeLineSeparators: true })) return false;
	const [base, ...params] = trimmed.split(";").map((part) => part.trim().toLowerCase());
	if (base !== "text/html") return false;
	return params.every((param) => {
		if (!param) return true;
		const parts = param.split("=").map((s) => s.trim());
		if (parts.length !== 2) return false;
		const [k, v] = parts;
		return (k === "profile" && v === "mcp-app") || (k === "charset" && (v === "utf-8" || v === "utf8"));
	});
}

/** Extract `_meta.ui.resourceUri` and optional `_meta.ui.csp` from tool metadata or tool call results. */
export function extractMcpAppResourceMeta(input: unknown): McpAppResourceDescriptor | null {
	const ui = asPlainObject(asPlainObject(asPlainObject(input, "mcpAppMeta")?._meta, "_meta")?.ui, "_meta.ui");
	if (!ui || ui.resourceUri === undefined) return null;
	const resourceUri = validateMcpAppResourceUri(ui.resourceUri);
	const csp = parseMcpAppDeclaredCsp(ui.csp);
	return {
		resourceUri,
		...(csp ? { csp } : {}),
		...(typeof ui.prefersBorder === "boolean" ? { prefersBorder: ui.prefersBorder } : {}),
	};
}

function mergeDeclaredCsp(
	a: McpAppDeclaredCspDto | undefined,
	b: McpAppDeclaredCspDto | undefined,
): McpAppDeclaredCspDto | undefined {
	if (!a || !b) return a ?? b;
	const out: Record<string, readonly string[]> = {};
	for (const k of CSP_KEYS) if (a[k] || b[k]) out[k] = [...(a[k] ?? []), ...(b[k] ?? [])];
	return out as McpAppDeclaredCspDto;
}

function decodeResourceHtml(item: McpResourceContentItem, maxBytes: number): { html: string; bytes: number } {
	if (typeof item.text === "string") {
		const bytes = Buffer.byteLength(item.text, "utf8");
		if (bytes > maxBytes)
			throw new NshHostError("PAYLOAD_TOO_LARGE", `MCP App HTML exceeds ${maxBytes} bytes`);
		return { html: item.text, bytes };
	}
	if (typeof item.blob === "string") {
		const maxB64 = Math.ceil((maxBytes * 4) / 3) + 4;
		if (item.blob.length > maxB64 + MAX_BLOB_WHITESPACE_OVERHEAD) {
			throw new NshHostError("PAYLOAD_TOO_LARGE", `MCP App HTML blob exceeds ${maxBytes} bytes`);
		}
		const compact = item.blob.replaceAll(/\s+/gu, "");
		if (!compact || !SAFE_BASE64_RE.test(compact) || compact.length > maxB64) {
			throw new NshHostError(
				"PAYLOAD_TOO_LARGE",
				`MCP App HTML blob exceeds ${maxBytes} bytes or is invalid`,
			);
		}
		const buf = Buffer.from(compact, "base64");
		if (buf.length > maxBytes)
			throw new NshHostError("PAYLOAD_TOO_LARGE", `MCP App HTML exceeds ${maxBytes} bytes`);
		return { html: buf.toString("utf8"), bytes: buf.length };
	}
	throw new NshHostError("INVALID_RESOURCE", "MCP App resource contains neither text nor blob HTML");
}

/** Lazily read a `ui://` MCP resource on demand with URI, MIME, size (<= 2 MiB), and timeout guards. */
export async function readLazyMcpAppResource(
	opts: ReadLazyMcpAppResourceOptions,
): Promise<LoadedMcpAppResource> {
	const serverName = opts.serverName.trim();
	if (!SERVER_NAME_RE.test(serverName) || serverName.includes("..")) {
		throw new NshHostError("INVALID_PARAMS", "Invalid MCP serverName");
	}
	const resourceUri = validateMcpAppResourceUri(opts.resourceUri);
	const rawMax = opts.maxBytes ?? MAX_MCP_APP_HTML_BYTES;
	const maxBytes =
		Number.isFinite(rawMax) && rawMax >= 1
			? Math.min(rawMax, MAX_MCP_APP_HTML_BYTES)
			: MAX_MCP_APP_HTML_BYTES;
	const rawTimeout = opts.timeoutMs ?? DEFAULT_MCP_APP_READ_TIMEOUT_MS;
	const timeoutMs =
		Number.isFinite(rawTimeout) && rawTimeout >= 1 ? rawTimeout : DEFAULT_MCP_APP_READ_TIMEOUT_MS;
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	opts.signal?.addEventListener("abort", onAbort, { once: true });
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_r, reject) => {
		timer = setTimeout(() => {
			reject(new NshHostError("TIMEOUT", `MCP resource read timed out after ${timeoutMs}ms`));
			controller.abort();
		}, timeoutMs);
		timer.unref?.();
	});
	const readTask = opts.reader(serverName, resourceUri, controller.signal);
	readTask.catch(() => undefined);
	try {
		const res = await Promise.race([readTask, timeout]);
		const first = res?.contents?.[0];
		if (!first) throw new NshHostError("NOT_FOUND", "MCP resource read returned empty contents");
		if (first.uri !== undefined) validateMcpAppResourceUri(first.uri);
		if (!isValidMcpAppHtmlMime(first.mimeType)) {
			throw new NshHostError("UNSUPPORTED_MEDIA_TYPE", "MCP App resource must have text/html MIME type");
		}
		const { html, bytes } = decodeResourceHtml(first, maxBytes);
		const itemUi = asPlainObject(asPlainObject(first._meta, "_meta")?.ui, "_meta.ui");
		const csp = mergeDeclaredCsp(opts.declaredCsp, itemUi ? parseMcpAppDeclaredCsp(itemUi.csp) : undefined);
		return {
			serverName,
			resourceUri,
			mimeType: first.mimeType as string,
			html,
			byteLength: bytes,
			...(csp ? { csp } : {}),
		};
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
	}
}
