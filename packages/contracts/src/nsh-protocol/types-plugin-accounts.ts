export type PluginAuthMethod = "api_key" | "oauth" | "email";
export type PluginSecretDelivery = "bearer" | "env" | "header" | "email_param";
export type PluginGrantStatus = "active" | "paused_domain_drift" | "revoked" | "expired";
export type PluginConsumerKind = "plugin" | "mcp_server" | "connector";
export type PluginPermissionBucket = "exclusive" | "shared" | "system";
export type PluginLocalizedText = readonly [zh: string, en: string];

export interface DomainDriftDiff {
	readonly addedDomains: readonly string[];
	readonly removedDomains: readonly string[];
	readonly addedEnvKeys: readonly string[];
	readonly removedEnvKeys: readonly string[];
	readonly previousDelivery?: PluginSecretDelivery;
	readonly nextDelivery?: PluginSecretDelivery;
	readonly previousDomainsHash: string;
	readonly nextDomainsHash: string;
}

/** Sanitized account DTO: never includes raw secrets, tokens, or credentials. */
export interface AccountSummaryDto {
	readonly accountId: string;
	readonly provider: string;
	readonly label: string;
	readonly maskedHint: string;
	readonly method: PluginAuthMethod;
	readonly issuer?: string;
	readonly subject?: string;
	readonly tenant?: string;
	readonly createdAt: string;
	readonly updatedAt?: string;
	readonly isDefault?: boolean;
	readonly consumerCount?: number;
}

export interface GrantSummaryDto {
	readonly grantId: string;
	readonly accountId: string;
	readonly provider: string;
	readonly consumerKind: PluginConsumerKind;
	readonly consumerId: string;
	readonly projectCwd?: string | null;
	readonly scope: "global" | "project";
	readonly domains: readonly string[];
	readonly domainsHash: string;
	readonly delivery: PluginSecretDelivery;
	readonly envKeys: readonly string[];
	readonly revision: string;
	readonly status: PluginGrantStatus;
	readonly driftDiff?: DomainDriftDiff | null;
	readonly grantedAt: string;
	readonly updatedAt?: string;
}

export interface PluginPermissionRuleDto {
	readonly ruleId: string;
	readonly label: PluginLocalizedText;
	readonly scope: PluginPermissionBucket;
	readonly action: string;
	readonly subject: string;
	readonly source?: string;
	readonly createdAt?: string;
	readonly revocable: boolean;
}

export type AccountsListInput = {
	readonly provider?: string;
	readonly cwd?: string;
	readonly consumerId?: string;
};
export type AccountsListResult = {
	readonly revision: number;
	readonly accounts: readonly AccountSummaryDto[];
	readonly grants: readonly GrantSummaryDto[];
};

export interface AccountsConnectInput {
	readonly provider: string;
	readonly label?: string;
	readonly method: PluginAuthMethod;
	readonly secret?: string;
	readonly email?: string;
	readonly metadata?: Readonly<Record<string, string>>;
	readonly consumerKind?: PluginConsumerKind;
	readonly consumerId?: string;
	readonly projectCwd?: string;
	readonly scope?: "global" | "project";
	readonly domains?: readonly string[];
	readonly envKeys?: readonly string[];
	readonly delivery?: PluginSecretDelivery;
	readonly revision?: string;
}

export interface AccountsConnectResult {
	readonly ok: true;
	readonly account: AccountSummaryDto;
	readonly grant?: GrantSummaryDto;
	readonly authorizationUrl?: string;
}
export interface AccountsSwitchInput {
	readonly provider: string;
	readonly accountId: string;
	readonly consumerKind: PluginConsumerKind;
	readonly consumerId: string;
	readonly projectCwd?: string;
	readonly scope?: "global" | "project";
}
export interface AccountsSwitchResult {
	readonly ok: true;
	readonly grant: GrantSummaryDto;
	readonly generation: number;
}

export interface AccountsRevokeInput {
	readonly grantId?: string;
	readonly provider?: string;
	readonly consumerId?: string;
	readonly projectCwd?: string;
}

export interface AccountsRevokeResult {
	readonly ok: true;
	readonly revokedGrantIds: readonly string[];
}

export interface AccountsResignInput {
	readonly grantId: string;
	readonly expectedDomainsHash: string;
	readonly revision?: string;
}

export interface AccountsResignResult {
	readonly ok: true;
	readonly grant: GrantSummaryDto;
}

export interface AccountsDisconnectProviderInput {
	readonly provider: string;
	readonly accountId?: string;
}

export interface AccountsDisconnectProviderResult {
	readonly ok: true;
	readonly provider: string;
	readonly removedAccountIds: readonly string[];
	readonly revokedGrantIds: readonly string[];
	readonly remoteRevokeStatus: "revoked" | "not_applicable" | "failed";
	readonly remoteRevokeError?: string;
}

export interface AccountMigrationItemDto {
	readonly itemId: string;
	readonly sourceKind: "mcp_json" | "connector" | "oauth_store" | "zotero_v1";
	readonly sourcePath: string;
	readonly provider: string;
	readonly serverOrConsumerId: string;
	readonly secretKeys: readonly string[];
	readonly referenceCount: number;
	readonly canAutoMigrate: boolean;
	readonly reason?: string;
}

export interface AccountsMigrationPlanResult {
	readonly planId: string;
	readonly generatedAt: string;
	readonly items: readonly AccountMigrationItemDto[];
	readonly totalSecrets: number;
}

export interface AccountsRunMigrationInput {
	readonly planId: string;
	readonly itemIds?: readonly string[];
}

export interface AccountsRunMigrationResult {
	readonly ok: boolean;
	readonly migratedIds: readonly string[];
	readonly skippedIds: readonly string[];
	readonly failed: ReadonlyArray<{ readonly itemId: string; readonly error: string }>;
}

export interface PluginsListPermissionsInput {
	readonly installId?: string;
	readonly pluginKey?: string;
	readonly cwd?: string;
}

export interface PluginsListPermissionsResult {
	readonly mtimeMs: number;
	readonly rules: readonly PluginPermissionRuleDto[];
}

export interface PluginsRevokePermissionInput {
	readonly installId: string;
	readonly ruleId: string;
	readonly expectedMtimeMs: number;
}

export interface PluginsRevokePermissionResult {
	readonly ok: true;
	readonly ruleId: string;
	readonly mtimeMs: number;
}

export interface PluginsClearPermissionsInput {
	readonly installId: string;
	readonly expectedMtimeMs: number;
}

export interface PluginsClearPermissionsResult {
	readonly ok: true;
	readonly clearedCount: number;
	readonly mtimeMs: number;
}

export interface AccountsChangedEvent {
	readonly type: "accounts.changed";
	readonly scope: "global" | "project";
	readonly revision: number;
	readonly provider?: string;
	readonly accountId?: string;
	readonly grantId?: string;
	readonly status?: PluginGrantStatus | "failed";
	readonly error?: string;
}

export interface NshPluginAccountsRpcMethods {
	"accounts.list": (input?: AccountsListInput) => Promise<AccountsListResult>;
	"accounts.connect": (input: AccountsConnectInput) => Promise<AccountsConnectResult>;
	"accounts.switch": (input: AccountsSwitchInput) => Promise<AccountsSwitchResult>;
	"accounts.revoke": (input: AccountsRevokeInput) => Promise<AccountsRevokeResult>;
	"accounts.resign": (input: AccountsResignInput) => Promise<AccountsResignResult>;
	"accounts.disconnectProvider": (
		input: AccountsDisconnectProviderInput,
	) => Promise<AccountsDisconnectProviderResult>;
	"accounts.migrationPlan": () => Promise<AccountsMigrationPlanResult>;
	"accounts.runMigration": (input: AccountsRunMigrationInput) => Promise<AccountsRunMigrationResult>;
	"plugins.listPermissions": (input: PluginsListPermissionsInput) => Promise<PluginsListPermissionsResult>;
	"plugins.revokePermission": (input: PluginsRevokePermissionInput) => Promise<PluginsRevokePermissionResult>;
	"plugins.clearPermissions": (input: PluginsClearPermissionsInput) => Promise<PluginsClearPermissionsResult>;
}
