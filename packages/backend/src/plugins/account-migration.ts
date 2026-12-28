import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	AccountMigrationItemDto,
	AccountsMigrationPlanResult,
	AccountsRunMigrationResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { AccountStore } from "../extensions/account-store";
import type { HostCredentialVault } from "../extensions/credential-vault";
import { sanitizeSecretText } from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";
import {
	extractMcpServers,
	type McpJsonTarget,
	parseMcpJsonStrict,
	updateMcpJson,
} from "../session-engine/mcp-json-store";
import type { GrantService } from "./grant-service";
import { canonicalizeProviderId, getTrustedProvider, listTrustedProviders } from "./provider-registry";

const SENSITIVE_ENV_KEY_RE =
	/(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)$/iu;
const SENSITIVE_HEADER_RE = /^(?:authorization|x-api-key|api-key|x-auth-token)$/iu;

const KNOWN_ENV_TO_PROVIDER = new Map<string, string>();
for (const policy of listTrustedProviders()) {
	for (const key of policy.allowedEnvKeys) {
		if (key !== "ZOTERO_LIBRARY_ID" && key !== "ZOTERO_LIBRARY_TYPE") {
			KNOWN_ENV_TO_PROVIDER.set(key, policy.provider);
		}
	}
}

export function isSensitiveConnectorEnvKey(key: string): boolean {
	return KNOWN_ENV_TO_PROVIDER.has(key) || SENSITIVE_ENV_KEY_RE.test(key);
}

export function inferProviderForEnvKeys(serverName: string, keys: readonly string[]): string {
	for (const key of keys) {
		const mapped = KNOWN_ENV_TO_PROVIDER.get(key);
		if (mapped) return mapped;
	}
	const lower = serverName.toLowerCase();
	if (lower.includes("zotero")) return "zotero";
	if (lower.includes("github")) return "github-remote";
	if (lower.includes("drive")) return "google-drive-remote";
	if (lower.includes("notion")) return "notion-remote";
	return canonicalizeProviderId(serverName);
}

interface InternalMigrationEntry {
	readonly dto: AccountMigrationItemDto;
	readonly target?: McpJsonTarget;
	readonly serverName: string;
	readonly envSecrets: Readonly<Record<string, string>>;
	readonly headerSecrets: Readonly<Record<string, string>>;
}

function extractMatchingStrings(raw: unknown, predicate: (key: string) => boolean): Record<string, string> {
	const out: Record<string, string> = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof v === "string" && v.trim() && predicate(k)) out[k] = v;
	}
	return out;
}

function stripMatchingKeys(
	raw: unknown,
	predicate: (key: string) => boolean,
): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const cleaned: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!predicate(k)) cleaned[k] = v;
	}
	return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function scanMcpJsonTarget(target: McpJsonTarget): InternalMigrationEntry[] {
	const filePath =
		target.scope === "project" ? join(target.cwd, ".pi", "mcp.json") : join(target.agentDir, "mcp.json");
	if (!existsSync(filePath)) return [];
	let servers: Record<string, unknown>;
	try {
		servers = extractMcpServers(parseMcpJsonStrict(readFileSync(filePath, "utf8"), filePath)).servers;
	} catch {
		return [];
	}
	const out: InternalMigrationEntry[] = [];
	for (const [serverName, rawEntry] of Object.entries(servers)) {
		if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
		const entry = rawEntry as Record<string, unknown>;
		const envSecrets = extractMatchingStrings(entry.env, isSensitiveConnectorEnvKey);
		const headerSecrets = extractMatchingStrings(entry.headers, (k) => SENSITIVE_HEADER_RE.test(k));
		const secretKeys = [...Object.keys(envSecrets), ...Object.keys(headerSecrets)].sort();
		if (secretKeys.length === 0) continue;
		out.push({
			dto: {
				itemId: `mcp:${target.scope}:${serverName}`,
				sourceKind: "mcp_json",
				sourcePath: filePath,
				provider: inferProviderForEnvKeys(serverName, secretKeys),
				serverOrConsumerId: serverName,
				secretKeys,
				referenceCount: 1,
				canAutoMigrate: true,
			},
			target,
			serverName,
			envSecrets,
			headerSecrets,
		});
	}
	return out;
}

function scanOAuthStore(agentDir: string): InternalMigrationEntry[] {
	const authPath = join(agentDir, "mcp-auth.json");
	if (!existsSync(authPath)) return [];
	try {
		const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
		return Object.keys(parsed as Record<string, unknown>).map((key) => ({
			dto: {
				itemId: `oauth:${key}`,
				sourceKind: "oauth_store" as const,
				sourcePath: authPath,
				provider: inferProviderForEnvKeys(key, []),
				serverOrConsumerId: key,
				secretKeys: ["oauth_token"],
				referenceCount: 1,
				canAutoMigrate: false,
				reason: "External OAuth token requires interactive reconnect under RFC 8252 PKCE flow",
			},
			serverName: key,
			envSecrets: {},
			headerSecrets: {},
		}));
	} catch {
		return [];
	}
}

export class AccountMigrationService {
	private readonly cachedPlans = new Map<
		string,
		{ readonly plan: AccountsMigrationPlanResult; readonly entries: readonly InternalMigrationEntry[] }
	>();

	constructor(
		private readonly agentDir: string,
		private readonly vault: HostCredentialVault,
		private readonly accountStore: AccountStore,
		private readonly grantService: GrantService,
	) {}

	async buildPlan(trustedProjectCwds: readonly string[] = []): Promise<AccountsMigrationPlanResult> {
		const entries: InternalMigrationEntry[] = [
			...scanMcpJsonTarget({ scope: "global", agentDir: this.agentDir }),
			...trustedProjectCwds.flatMap((cwd) =>
				scanMcpJsonTarget({ scope: "project", agentDir: this.agentDir, cwd, projectTrusted: true }),
			),
			...scanOAuthStore(this.agentDir),
		];
		const zotero = await this.vault.zotero();
		if (zotero?.apiKey || zotero?.localApiKey) {
			entries.push({
				dto: {
					itemId: "zotero:v1:default",
					sourceKind: "zotero_v1",
					sourcePath: this.vault.filePath(),
					provider: "zotero",
					serverOrConsumerId: "zotero",
					secretKeys: ["ZOTERO_API_KEY"],
					referenceCount: 1,
					canAutoMigrate: false,
					reason: "Already adapted in-place via strict v1 reference without copying plaintext",
				},
				serverName: "zotero",
				envSecrets: {},
				headerSecrets: {},
			});
		}
		const planId = `mig_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const items = entries.map((e) => e.dto);
		const plan: AccountsMigrationPlanResult = {
			planId,
			generatedAt: new Date().toISOString(),
			items,
			totalSecrets: items.reduce((acc, item) => acc + item.secretKeys.length, 0),
		};
		this.cachedPlans.set(planId, { plan, entries });
		return plan;
	}

	async runMigration(planId: string, itemIds?: readonly string[]): Promise<AccountsRunMigrationResult> {
		const cached = this.cachedPlans.get(planId);
		if (!cached) throw new NshHostError("NOT_FOUND", `Migration plan not found: ${planId}`);
		if (!this.accountStore.isProtectorAvailable()) {
			throw new NshHostError("KEYCHAIN_UNAVAILABLE", "Cannot migrate secrets without a usable key protector");
		}
		const filterSet = itemIds?.length ? new Set(itemIds) : undefined;
		const migratedIds: string[] = [];
		const skippedIds: string[] = [];
		const failed: Array<{ readonly itemId: string; readonly error: string }> = [];

		for (const entry of cached.entries) {
			if (filterSet && !filterSet.has(entry.dto.itemId)) continue;
			if (!entry.dto.canAutoMigrate || !entry.target) {
				skippedIds.push(entry.dto.itemId);
				continue;
			}
			try {
				await this.migrateSingleMcpEntry(entry);
				migratedIds.push(entry.dto.itemId);
			} catch (err) {
				const secrets = [...Object.values(entry.envSecrets), ...Object.values(entry.headerSecrets)];
				failed.push({
					itemId: entry.dto.itemId,
					error: sanitizeSecretText(
						err instanceof Error ? err.message : String(err),
						"Migration failed",
						secrets,
					),
				});
			}
		}
		return { ok: failed.length === 0, migratedIds, skippedIds, failed };
	}

	private async migrateSingleMcpEntry(entry: InternalMigrationEntry): Promise<void> {
		const target = entry.target;
		const primarySecret = Object.values(entry.envSecrets)[0] ?? Object.values(entry.headerSecrets)[0];
		if (!target || !primarySecret) return;
		const policy = getTrustedProvider(entry.dto.provider);
		const saved = await this.accountStore.saveAccount({
			provider: entry.dto.provider,
			label: `${entry.serverName} (migrated)`,
			method: "api_key",
			...(policy ? { issuer: policy.issuer } : {}),
			secret: {
				apiKey: primarySecret,
				...(Object.keys(entry.envSecrets).length > 1 ? { extra: entry.envSecrets } : {}),
			},
		});
		if (!(await this.accountStore.resolveSecret(saved.account.accountId))) {
			throw new Error("Account vault read-back verification failed after migration");
		}
		if (policy) {
			await this.grantService.createGrant({
				accountId: saved.account.accountId,
				provider: policy.provider,
				consumerKind: "mcp_server",
				consumerId: entry.serverName,
				scope: target.scope,
				projectCwd: target.scope === "project" ? target.cwd : null,
				domains: policy.allowedDomains,
				delivery:
					Object.keys(entry.headerSecrets).length > 0 && policy.allowedDeliveries.includes("header")
						? "header"
						: policy.defaultDelivery,
				envKeys: Object.keys(entry.envSecrets).filter((k) => policy.allowedEnvKeys.includes(k)),
			});
		}
		await updateMcpJson(target, (servers) => {
			const raw = servers[entry.serverName];
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
			const nextEntry: Record<string, unknown> = {
				...(raw as Record<string, unknown>),
				accountRef: saved.account.accountId,
			};
			const cleanedEnv = stripMatchingKeys(nextEntry.env, isSensitiveConnectorEnvKey);
			if (cleanedEnv) nextEntry.env = cleanedEnv;
			else delete nextEntry.env;
			const cleanedHeaders = stripMatchingKeys(nextEntry.headers, (k) => SENSITIVE_HEADER_RE.test(k));
			if (cleanedHeaders) nextEntry.headers = cleanedHeaders;
			else delete nextEntry.headers;
			return { ...servers, [entry.serverName]: nextEntry };
		});
	}
}
