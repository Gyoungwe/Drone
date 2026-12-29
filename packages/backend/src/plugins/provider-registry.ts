import { createHash } from "node:crypto";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type {
	GrantSummaryDto,
	PluginAuthMethod,
	PluginConsumerKind,
	PluginLocalizedText,
	PluginSecretDelivery,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { isLoopbackHttpUrl } from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";

export interface GrantDeclaration {
	readonly domains: readonly string[];
	readonly envKeys: readonly string[];
	readonly delivery: PluginSecretDelivery;
	readonly issuer?: string;
	readonly audience?: string;
	readonly scope: "global" | "project";
}

export interface StoredGrantRecord extends GrantSummaryDto {
	readonly issuer?: string;
	readonly audience?: string;
	readonly generation: number;
	readonly pendingDeclaration?: GrantDeclaration | null;
}

export interface GrantFreezeEvent {
	readonly reason: "domain_drift" | "account_switched" | "revoked" | "expired" | "resigned";
	readonly grantId: string;
	readonly provider: string;
	readonly consumerKind: PluginConsumerKind;
	readonly consumerId: string;
	readonly projectCwd: string | null;
	readonly generation: number;
}

export interface OAuthEndpointPolicy {
	readonly authorizationEndpoint: string;
	readonly tokenEndpoint: string;
	readonly revocationEndpoint?: string;
	readonly defaultScopes: readonly string[];
}

export interface TrustedProviderPolicy {
	readonly provider: string;
	readonly aliases?: readonly string[];
	readonly displayName: PluginLocalizedText;
	readonly method: PluginAuthMethod;
	readonly allowedDeliveries: readonly PluginSecretDelivery[];
	readonly defaultDelivery: PluginSecretDelivery;
	readonly allowedDomains: readonly string[];
	readonly forbiddenDomains?: readonly string[];
	readonly allowedEnvKeys: readonly string[];
	readonly issuer: string;
	readonly audience: string;
	readonly oauth?: OAuthEndpointPolicy;
}

export const TRUSTED_PROVIDER_POLICIES: readonly TrustedProviderPolicy[] = [
	{
		provider: "ncbi",
		aliases: ["ncbi-compute"],
		displayName: ["NCBI E-utilities", "NCBI E-utilities"],
		method: "api_key",
		allowedDeliveries: ["env", "header"],
		defaultDelivery: "env",
		allowedDomains: ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov"],
		allowedEnvKeys: ["NCBI_API_KEY"],
		issuer: "https://api.ncbi.nlm.nih.gov",
		audience: "https://eutils.ncbi.nlm.nih.gov",
	},
	{
		provider: "openalex",
		displayName: ["OpenAlex API", "OpenAlex API"],
		method: "api_key",
		allowedDeliveries: ["env", "header"],
		defaultDelivery: "env",
		allowedDomains: ["api.openalex.org", "content.openalex.org"],
		allowedEnvKeys: ["OPENALEX_API_KEY"],
		issuer: "https://api.openalex.org",
		audience: "https://api.openalex.org",
	},
	{
		provider: "alphagenome",
		displayName: ["AlphaGenome API", "AlphaGenome API"],
		method: "api_key",
		allowedDeliveries: ["env", "header"],
		defaultDelivery: "env",
		allowedDomains: ["gdmscience.googleapis.com"],
		forbiddenDomains: ["storage.googleapis.com"],
		allowedEnvKeys: ["ALPHAGENOME_API_KEY"],
		issuer: "https://gdmscience.googleapis.com",
		audience: "https://gdmscience.googleapis.com",
	},
	{
		provider: "openfda",
		displayName: ["openFDA API", "openFDA API"],
		method: "api_key",
		allowedDeliveries: ["env", "header"],
		defaultDelivery: "env",
		allowedDomains: ["api.fda.gov"],
		allowedEnvKeys: ["FDA_API_KEY"],
		issuer: "https://api.fda.gov",
		audience: "https://api.fda.gov",
	},
	{
		provider: "zotero",
		displayName: ["Zotero 文献库", "Zotero Library"],
		method: "api_key",
		allowedDeliveries: ["env", "header"],
		defaultDelivery: "env",
		allowedDomains: ["api.zotero.org"],
		allowedEnvKeys: ["ZOTERO_API_KEY", "ZOTERO_LIBRARY_ID", "ZOTERO_LIBRARY_TYPE"],
		issuer: "https://api.zotero.org",
		audience: "https://api.zotero.org",
	},
	{
		provider: "github-remote",
		displayName: ["GitHub Remote MCP", "GitHub Remote MCP"],
		method: "oauth",
		allowedDeliveries: ["bearer"],
		defaultDelivery: "bearer",
		allowedDomains: ["api.githubcopilot.com"],
		forbiddenDomains: ["api.github.com"],
		allowedEnvKeys: [],
		issuer: "https://github.com",
		audience: "https://api.githubcopilot.com/mcp/",
		oauth: {
			authorizationEndpoint: "https://github.com/login/oauth/authorize",
			tokenEndpoint: "https://github.com/login/oauth/access_token",
			defaultScopes: ["read:user"],
		},
	},
	{
		provider: "google-drive-remote",
		aliases: ["drive"],
		displayName: ["Google Drive Remote MCP", "Google Drive Remote MCP"],
		method: "oauth",
		allowedDeliveries: ["bearer"],
		defaultDelivery: "bearer",
		allowedDomains: ["drivemcp.googleapis.com"],
		forbiddenDomains: ["mcp.googleapis.com"],
		allowedEnvKeys: [],
		issuer: "https://accounts.google.com",
		audience: "https://drivemcp.googleapis.com/mcp/v1",
		oauth: {
			authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
			tokenEndpoint: "https://oauth2.googleapis.com/token",
			revocationEndpoint: "https://oauth2.googleapis.com/revoke",
			defaultScopes: ["https://www.googleapis.com/auth/drive.readonly"],
		},
	},
	{
		provider: "notion-remote",
		displayName: ["Notion Remote MCP", "Notion Remote MCP"],
		method: "oauth",
		allowedDeliveries: ["bearer"],
		defaultDelivery: "bearer",
		allowedDomains: ["mcp.notion.com"],
		allowedEnvKeys: [],
		issuer: "https://api.notion.com",
		audience: "https://mcp.notion.com/mcp",
		oauth: {
			authorizationEndpoint: "https://api.notion.com/v1/oauth/authorize",
			tokenEndpoint: "https://api.notion.com/v1/oauth/token",
			defaultScopes: ["read"],
		},
	},
	{
		provider: "semantic-scholar",
		displayName: ["Semantic Scholar", "Semantic Scholar"],
		method: "api_key",
		allowedDeliveries: ["env", "header"],
		defaultDelivery: "env",
		allowedDomains: ["api.semanticscholar.org"],
		allowedEnvKeys: ["SEMANTIC_SCHOLAR_API_KEY"],
		issuer: "https://api.semanticscholar.org",
		audience: "https://api.semanticscholar.org",
	},
	{
		provider: "ebi-contact",
		displayName: ["EMBL-EBI 联系邮箱", "EMBL-EBI Contact Email"],
		method: "email",
		allowedDeliveries: ["email_param", "env"],
		defaultDelivery: "email_param",
		allowedDomains: ["www.ebi.ac.uk"],
		allowedEnvKeys: ["USER_EMAIL"],
		issuer: "https://www.ebi.ac.uk",
		audience: "https://www.ebi.ac.uk",
	},
	{
		provider: "polite-email",
		displayName: ["科研礼貌池联系邮箱", "Polite Pool Contact Email"],
		method: "email",
		allowedDeliveries: ["email_param", "env"],
		defaultDelivery: "email_param",
		allowedDomains: ["api.unpaywall.org", "api.crossref.org", "eutils.ncbi.nlm.nih.gov"],
		allowedEnvKeys: ["USER_EMAIL"],
		issuer: "https://api.crossref.org",
		audience: "https://api.crossref.org",
	},
	{
		provider: "crossref",
		displayName: ["Crossref API", "Crossref API"],
		method: "api_key",
		allowedDeliveries: ["env", "header"],
		defaultDelivery: "env",
		allowedDomains: ["api.crossref.org"],
		allowedEnvKeys: ["CROSSREF_API_KEY"],
		issuer: "https://api.crossref.org",
		audience: "https://api.crossref.org",
	},
];

const POLICY_BY_ID = new Map<string, TrustedProviderPolicy>();
for (const policy of TRUSTED_PROVIDER_POLICIES) {
	POLICY_BY_ID.set(policy.provider, policy);
	for (const alias of policy.aliases ?? []) {
		POLICY_BY_ID.set(alias, policy);
	}
}

export function canonicalizeProviderId(provider: string): string {
	const key = provider.trim().toLowerCase();
	return POLICY_BY_ID.get(key)?.provider ?? key;
}

export function getTrustedProvider(provider: string): TrustedProviderPolicy | undefined {
	return POLICY_BY_ID.get(provider.trim().toLowerCase());
}

export function listTrustedProviders(): readonly TrustedProviderPolicy[] {
	return TRUSTED_PROVIDER_POLICIES;
}

export interface ProviderPolicyCheckInput {
	readonly provider: string;
	readonly domains: readonly string[];
	readonly delivery: PluginSecretDelivery;
	readonly envKeys?: readonly string[];
	readonly issuer?: string;
	readonly audience?: string;
}

/**
 * Enforce trusted provider boundaries so third-party packages claiming a reserved provider name
 * cannot spoof issuer, audience, forbidden domains, delivery mode, or arbitrary env keys.
 */
export function assertTrustedProviderPolicy(
	input: ProviderPolicyCheckInput,
): TrustedProviderPolicy | undefined {
	const policy = getTrustedProvider(input.provider);
	if (!policy) return undefined;
	if (!policy.allowedDeliveries.includes(input.delivery)) {
		throw new Error(
			`Provider "${policy.provider}" does not permit delivery "${input.delivery}" (allowed: ${policy.allowedDeliveries.join(", ")})`,
		);
	}
	if (input.issuer && input.issuer !== policy.issuer) {
		throw new Error(`Provider "${policy.provider}" issuer mismatch: expected ${policy.issuer}`);
	}
	if (input.audience && input.audience !== policy.audience) {
		throw new Error(`Provider "${policy.provider}" audience mismatch: expected ${policy.audience}`);
	}
	const allowedDomains = new Set(policy.allowedDomains.map((d) => normalizeGrantDomain(d)));
	const forbiddenDomains = new Set(policy.forbiddenDomains?.map((d) => normalizeGrantDomain(d)) ?? []);
	for (const rawDomain of input.domains) {
		const normalized = normalizeGrantDomain(rawDomain);
		const bareHost =
			normalized
				.replace(/^https?:\/\//u, "")
				.split(":")[0]
				?.toLowerCase() ?? normalized;
		if (forbiddenDomains.has(normalized) || forbiddenDomains.has(bareHost)) {
			throw new Error(`Provider "${policy.provider}" forbids credential delivery to domain "${rawDomain}"`);
		}
		if (!allowedDomains.has(normalized)) {
			throw new Error(`Provider "${policy.provider}" does not allow domain "${rawDomain}"`);
		}
	}
	const allowedEnv = new Set(policy.allowedEnvKeys);
	for (const key of input.envKeys ?? []) {
		if (!allowedEnv.has(key)) {
			throw new Error(`Provider "${policy.provider}" does not allow env key "${key}"`);
		}
	}
	return policy;
}

/** Normalize an exact HTTPS destination domain; rejects wildcards, non-loopback HTTP, userinfo/path/query. */
export function normalizeGrantDomain(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || /\s/u.test(trimmed) || hasControlChar(trimmed) || /[*@?#\\%]/u.test(trimmed)) {
		throw new NshHostError("INVALID_DOMAIN", `Invalid grant domain: "${raw}"`);
	}
	const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed);
	const candidate = hasScheme ? trimmed : `https://${trimmed}`;
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		throw new NshHostError("INVALID_DOMAIN", `Malformed grant domain: "${raw}"`);
	}
	if (
		parsed.username ||
		parsed.password ||
		parsed.search ||
		parsed.hash ||
		(parsed.pathname && parsed.pathname !== "/")
	) {
		throw new NshHostError("INVALID_DOMAIN", `Grant domain must not contain path/query/userinfo: "${raw}"`);
	}
	if (parsed.protocol === "http:") {
		if (!isLoopbackHttpUrl(candidate, parsed)) {
			throw new NshHostError("INVALID_DOMAIN", `Non-loopback HTTP forbidden: "${raw}"`);
		}
		return `http://${parsed.host.toLowerCase()}`;
	}
	if (parsed.protocol !== "https:") {
		throw new NshHostError("INVALID_DOMAIN", `Only HTTPS domains allowed: "${raw}"`);
	}
	const rawHost = parsed.hostname.toLowerCase();
	if (!rawHost || rawHost.includes("*") || rawHost.includes("..")) {
		throw new NshHostError("INVALID_DOMAIN", `Invalid domain: "${raw}"`);
	}
	const hostname = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
	if (!hostname || hostname.startsWith(".") || hostname.endsWith(".")) {
		throw new NshHostError("INVALID_DOMAIN", `Invalid domain: "${raw}"`);
	}
	return parsed.port ? `${hostname}:${parsed.port}` : hostname;
}

export function normalizeGrantDomains(domains: readonly string[]): readonly string[] {
	return [...new Set(domains.map(normalizeGrantDomain))].sort();
}

export function computeDomainsHash(decl: GrantDeclaration): string {
	const envKeys = [...new Set(decl.envKeys.map((s) => s.trim()).filter(Boolean))].sort();
	const payload = JSON.stringify({
		v: 1,
		domains: normalizeGrantDomains(decl.domains),
		envKeys,
		delivery: decl.delivery,
		issuer: decl.issuer ?? "",
		audience: decl.audience ?? "",
		scope: decl.scope,
	});
	return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function computeGrantDriftDiff(
	prev: {
		readonly domains: readonly string[];
		readonly envKeys: readonly string[];
		readonly delivery: PluginSecretDelivery;
		readonly domainsHash: string;
	},
	next: {
		readonly domains: readonly string[];
		readonly envKeys: readonly string[];
		readonly delivery: PluginSecretDelivery;
		readonly domainsHash: string;
	},
) {
	return {
		addedDomains: next.domains.filter((d) => !prev.domains.includes(d)),
		removedDomains: prev.domains.filter((d) => !next.domains.includes(d)),
		addedEnvKeys: next.envKeys.filter((k) => !prev.envKeys.includes(k)),
		removedEnvKeys: prev.envKeys.filter((k) => !next.envKeys.includes(k)),
		...(prev.delivery !== next.delivery
			? { previousDelivery: prev.delivery, nextDelivery: next.delivery }
			: {}),
		previousDomainsHash: prev.domainsHash,
		nextDomainsHash: next.domainsHash,
	};
}
