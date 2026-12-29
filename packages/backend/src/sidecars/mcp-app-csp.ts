import { isIP } from "node:net";
import {
	hasControlChar,
	type McpAppDeclaredCspDto,
	type McpAppRejectedDomainDto,
} from "@gyoungwe/drone-contracts";

const [MAX_ORIGIN_LEN, SAFE_NONCE_RE] = [253, /^[A-Za-z0-9_-]{8,128}$/u] as const;
const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata.goog"]);
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".localdomain"];

export type ValidatedMcpAppOrigin =
	| { readonly ok: true; readonly origin: string }
	| { readonly ok: false; readonly reason: string };
export interface EvaluateMcpAppCspInput {
	readonly declared?: McpAppDeclaredCspDto;
	readonly hostAllowedDomains?: readonly string[];
	readonly userApprovedDomains?: readonly string[];
	readonly offlineMode?: boolean;
}
export interface EvaluatedMcpAppCspPolicy {
	readonly approvedConnectDomains: readonly string[];
	readonly approvedResourceDomains: readonly string[];
	readonly pendingApprovalDomains: readonly string[];
	readonly rejectedDomains: readonly McpAppRejectedDomainDto[];
	readonly offlineBlocked: boolean;
}
export type BuildMcpAppCspOptions = { readonly nonce: string; readonly policy?: EvaluatedMcpAppCspPolicy };

/** Validate an external HTTPS origin for MCP App CSP (blocks wildcards, non-https, IPs, localhost/metadata). */
export function validateMcpAppExternalOrigin(raw: string): ValidatedMcpAppOrigin {
	const trimmed = raw.trim();
	if (
		!trimmed ||
		trimmed.length > MAX_ORIGIN_LEN ||
		hasControlChar(trimmed, { includeLineSeparators: true }) ||
		/\s/u.test(trimmed)
	) {
		return { ok: false, reason: "Origin is empty, oversized, or contains invalid characters" };
	}
	if (trimmed.includes("*")) return { ok: false, reason: "Wildcard domains are forbidden" };
	if (!/^https:\/\//iu.test(trimmed)) return { ok: false, reason: "Only https:// origins are allowed" };
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, reason: "Malformed origin URL" };
	}
	if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
		return { ok: false, reason: "Invalid origin protocol or embedded credentials" };
	}
	if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
		return { ok: false, reason: "CSP entry must be a bare origin without path, query, or fragment" };
	}
	const bareHost = parsed.hostname
		.toLowerCase()
		.replaceAll(/^\[|\]$/gu, "")
		.replace(/\.+$/u, "");
	if (!bareHost || isIP(bareHost) !== 0)
		return { ok: false, reason: "IP address literals are forbidden to prevent SSRF" };
	if (
		!bareHost.includes(".") ||
		BLOCKED_HOSTS.has(bareHost) ||
		BLOCKED_SUFFIXES.some((s) => bareHost.endsWith(s))
	) {
		return { ok: false, reason: "Local, internal, or metadata hostnames are forbidden" };
	}
	return { ok: true, origin: parsed.origin };
}

function toValidOriginSet(domains: readonly string[] | undefined): Set<string> | undefined {
	if (!domains) return undefined;
	const set = new Set<string>();
	for (const raw of domains) {
		const check = validateMcpAppExternalOrigin(raw);
		if (check.ok) set.add(check.origin);
	}
	return set;
}

/** Compute strict CSP domain intersection: `(declared ∩ validPublicHttps ∩ hostAllowed) ∩ userApproved`. */
export function evaluateMcpAppCspPolicy(input: EvaluateMcpAppCspInput = {}): EvaluatedMcpAppCspPolicy {
	const hostSet = toValidOriginSet(input.hostAllowedDomains);
	const userSet = toValidOriginSet(input.userApprovedDomains) ?? new Set<string>();
	const [approvedConnect, approvedResource, pending, seenRej] = [
		new Set<string>(),
		new Set<string>(),
		new Set<string>(),
		new Set<string>(),
	];
	const rejected: McpAppRejectedDomainDto[] = [];
	let offlineBlocked = false;
	const reject = (domain: string, reason: string) => {
		const key = `${domain}\0${reason}`;
		if (!seenRej.has(key) && seenRej.add(key)) rejected.push({ domain, reason });
	};
	const apply = (list: readonly string[] | undefined, target: Set<string>) => {
		for (const raw of list ?? []) {
			const c = validateMcpAppExternalOrigin(raw);
			if (!c.ok) reject(raw, c.reason);
			else if (hostSet && !hostSet.has(c.origin)) reject(c.origin, "Outside host allowlist");
			else if (input.offlineMode) {
				offlineBlocked = true;
				reject(c.origin, "Offline mode denies external domains");
			} else (userSet.has(c.origin) ? target : pending).add(c.origin);
		}
	};
	apply(input.declared?.connectDomains, approvedConnect);
	apply(input.declared?.resourceDomains, approvedResource);
	for (const d of input.declared?.frameDomains ?? []) reject(d, "frameDomains are forbidden");
	for (const d of input.declared?.baseUriDomains ?? []) reject(d, "baseUriDomains are forbidden");
	return {
		approvedConnectDomains: [...approvedConnect].sort(),
		approvedResourceDomains: [...approvedResource].sort(),
		pendingApprovalDomains: [...pending].sort(),
		rejectedDomains: rejected,
		offlineBlocked,
	};
}

/** Build strict zero-egress-by-default CSP header for `ui://` MCP Apps. */
export function buildMcpAppCspHeader(options: BuildMcpAppCspOptions): string {
	if (!SAFE_NONCE_RE.test(options.nonce)) throw new Error("Invalid CSP nonce");
	const connect = options.policy?.approvedConnectDomains ?? [];
	const resources = options.policy?.approvedResourceDomains ?? [];
	return [
		"default-src 'self'",
		`script-src 'self' 'nonce-${options.nonce}'`,
		"style-src 'self' 'unsafe-inline'",
		`img-src ${["'self'", "data:", "blob:", ...resources].join(" ")}`,
		`connect-src ${connect.length > 0 ? connect.join(" ") : "'none'"}`,
		`font-src ${["'self'", ...resources].join(" ")}`,
		"frame-ancestors 'none'",
		"object-src 'none'",
		"base-uri 'none'",
	].join("; ");
}

/** Build complete security response headers for a served `ui://` MCP App document. */
export function buildMcpAppSecurityHeaders(options: BuildMcpAppCspOptions): Record<string, string> {
	return {
		"Content-Security-Policy": buildMcpAppCspHeader(options),
		"Referrer-Policy": "no-referrer",
		"X-Content-Type-Options": "nosniff",
		"Cache-Control": "no-store",
		"Cross-Origin-Resource-Policy": "same-origin",
		"X-Frame-Options": "DENY",
	};
}
