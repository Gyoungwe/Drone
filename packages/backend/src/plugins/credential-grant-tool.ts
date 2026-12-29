import { basename } from "node:path";
import { CONTROL_CHAR_RE, hasControlChar, redactSecrets } from "@gyoungwe/drone-contracts";
import type {
	PermissionCredentialConsumer,
	PermissionCredentialContext,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { PermissionConfirm, PermissionContextualOutcome } from "@gyoungwe/drone-contracts/permissions";
import { Type } from "typebox";
import { CURATED_RESEARCH_CONNECTORS } from "../nsh-host/handlers/connectors-catalog-data";
import { areSameProjectPathsSync } from "../project/project-path";
import { hostMcpTransportPool } from "../session-engine/mcp-transport-pool";
import type { InlineExtension, ToolDefinition } from "../session-engine/sdk";
import { recordKnownAccountProviders } from "./managed-env-hint";
import { canonicalizeProviderId, getTrustedProvider } from "./provider-registry";
import { PluginRegistryStore } from "./registry";
import { resolveServerIdsForConsumer } from "./runtime-wiring";
import { SCIENCE_PACKS } from "./science-packs";
import { getScienceProvider } from "./science-providers";
import { getHostPluginSecurityContext, type HostPluginSecurityContext } from "./session-skill-env";

export const REQUEST_CREDENTIAL_GRANT_TOOL = "request_credential_grant";
const ALLOWED_KEYS = new Set(["provider", "consumers", "reason"]);
const ALLOWED_CONSUMER_KEYS = new Set(["kind", "id"]);
const CONTROL_STRIP_RE = new RegExp(CONTROL_CHAR_RE.source, "gu");
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI/OSC escape stripping
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/gu;
const CONSUMER_OBJ = Type.Object(
	{
		kind: Type.Union([Type.Literal("plugin"), Type.Literal("mcp_server")]),
		id: Type.String({ minLength: 1, maxLength: 128 }),
	},
	{ additionalProperties: false },
);
const PARAMS = Type.Object(
	{
		provider: Type.String({ minLength: 1, maxLength: 64 }),
		consumers: Type.Optional(Type.Array(CONSUMER_OBJ, { minItems: 1, maxItems: 8 })),
		reason: Type.String({ minLength: 1, maxLength: 400 }),
	},
	{ additionalProperties: false },
);

export interface CredentialGrantToolDeps {
	readonly agentDir: string;
	readonly cwd: string;
	readonly confirm: PermissionConfirm;
	readonly securityContext?: HostPluginSecurityContext;
}

type ConsumerInput = { readonly kind: "plugin" | "mcp_server"; readonly id: string };
type GrantLike = {
	status: string;
	scope: "global" | "project";
	projectCwd?: string | null;
	consumerId: string;
};

const toolJson = (data: Record<string, unknown>, isError = false) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
	details: data,
	...(isError ? { isError: true } : {}),
});

function sanitizeReason(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const clean = raw
		.slice(0, 4096)
		.replaceAll(ANSI_ESCAPE_RE, "")
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(CONTROL_STRIP_RE, "")
		.trim();
	return redactSecrets(clean, undefined, "[redacted]", { highEntropy: false }).slice(0, 400).trim();
}

function parseConsumersInput(
	raw: unknown,
):
	| { readonly ok: true; readonly consumers?: readonly ConsumerInput[] }
	| { readonly ok: false; readonly error: string } {
	if (raw === undefined) return { ok: true };
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) {
		return { ok: false, error: "Invalid consumers array" };
	}
	const out: ConsumerInput[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return { ok: false, error: "Invalid consumer entry" };
		}
		const rec = item as Record<string, unknown>;
		if (Object.keys(rec).some((k) => !ALLOWED_CONSUMER_KEYS.has(k))) {
			return { ok: false, error: "Forbidden field in consumer entry" };
		}
		if (rec.kind !== "plugin" && rec.kind !== "mcp_server") {
			return { ok: false, error: "Invalid consumer kind" };
		}
		if (typeof rec.id !== "string" || !rec.id.trim() || rec.id.length > 128 || hasControlChar(rec.id)) {
			return { ok: false, error: "Invalid consumer id" };
		}
		out.push({ kind: rec.kind, id: rec.id.trim() });
	}
	return { ok: true, consumers: out };
}

function findAllowedConsumers(
	provider: string,
	registry: PluginRegistryStore,
	requested?: readonly ConsumerInput[],
) {
	const plugins = new Map<string, string>();
	const mcps = new Map<string, string>();
	const hasProv = (ids?: readonly string[]) =>
		ids?.some((id) => canonicalizeProviderId(id) === provider) ?? false;
	for (const pack of SCIENCE_PACKS) {
		if (hasProv(pack.providerIds)) plugins.set(pack.pluginKey, pack.name[0]);
		for (const m of pack.mcpServers) {
			if (m.provider && canonicalizeProviderId(m.provider) === provider) mcps.set(m.id, m.id);
		}
	}
	for (const rec of registry.read().plugins) {
		if (hasProv(rec.manifest.providers.map((p) => p.provider))) {
			plugins.set(rec.pluginKey, rec.manifest.name[0] ?? rec.pluginKey);
		}
	}
	for (const c of CURATED_RESEARCH_CONNECTORS) if (hasProv(c.optionalProviders)) mcps.set(c.id, c.name);
	if (!requested?.length) {
		const first = [...plugins.entries()][0] ?? [...mcps.entries()][0];
		const kind: "plugin" | "mcp_server" = plugins.size > 0 ? "plugin" : "mcp_server";
		return first
			? { ok: true as const, consumers: [{ kind, id: first[0], label: first[1] }] }
			: { ok: false as const, error: `No registered consumers accept provider "${provider}"` };
	}
	const out: PermissionCredentialConsumer[] = [];
	const seen = new Set<string>();
	for (const item of requested) {
		const id = item.id.trim();
		if (!id || hasControlChar(id)) return { ok: false as const, error: "Invalid consumer id" };
		const label = item.kind === "plugin" ? plugins.get(id) : mcps.get(id);
		if (!label) return { ok: false as const, error: `Consumer "${item.kind}:${id}" is not whitelisted` };
		const key = `${item.kind}:${id}`;
		if (!seen.has(key)) {
			seen.add(key);
			out.push({ kind: item.kind, id, label });
		}
	}
	return { ok: true as const, consumers: out };
}

function buildScopeHint(
	hasAccount: boolean,
	grants: readonly GrantLike[],
	cwd: string,
	targetIds: ReadonlySet<string>,
): string | undefined {
	if (!hasAccount) return undefined;
	const active = grants.filter((g) => g.status === "active");
	if (active.length === 0) return "已保存在账号库中，尚未授权";
	const same = (p?: string | null) => Boolean(p && areSameProjectPathsSync(p, cwd));
	const hasOther = active.some((g) => g.scope === "project" && Boolean(g.projectCwd) && !same(g.projectCwd));
	const hasCur = active.some(
		(g) => targetIds.has(g.consumerId) && (g.scope === "global" || same(g.projectCwd)),
	);
	if (hasOther && !hasCur) return "已配置，目前仅授权给其他项目";
	return hasCur ? undefined : "已配置，尚未授权给当前目标工具";
}

function pickConsumers(
	consumers: readonly PermissionCredentialConsumer[],
	outcome?: PermissionContextualOutcome,
) {
	if (outcome?.effect === "grant_credential_with_mcp") return consumers;
	const extra = new Set(outcome?.extraConsumerIds ?? []);
	const plugins = consumers.filter((c) => c.kind === "plugin");
	const selected = new Map<string, PermissionCredentialConsumer>();
	for (const c of plugins.length > 0 ? plugins : consumers) selected.set(`${c.kind}:${c.id}`, c);
	for (const c of consumers) if (extra.has(c.id)) selected.set(`${c.kind}:${c.id}`, c);
	return [...selected.values()];
}

async function applyGrant(
	deps: CredentialGrantToolDeps,
	sec: HostPluginSecurityContext,
	registry: PluginRegistryStore,
	policy: NonNullable<ReturnType<typeof getTrustedProvider>>,
	consumers: readonly PermissionCredentialConsumer[],
	outcome?: PermissionContextualOutcome,
	keyGuideUrl?: string,
) {
	const accounts = (await sec.accountStore.listAccounts(policy.provider)).accounts;
	const account = accounts.find((a) => a.isDefault) ?? accounts[0];
	if (!account) {
		return toolJson({
			granted: false,
			needsAccountSetup: true,
			provider: policy.provider,
			...(keyGuideUrl ? { keyGuideUrl } : {}),
		});
	}
	const scope: "global" | "project" = outcome?.effect === "grant_credential_global" ? "global" : "project";
	const grantedConsumers: Array<{ kind: "plugin" | "mcp_server"; id: string; grantId: string }> = [];
	const serverIds = new Set<string>();
	for (const c of pickConsumers(consumers, outcome)) {
		const g = await sec.grantService.createGrant({
			accountId: account.accountId,
			provider: policy.provider,
			consumerKind: c.kind,
			consumerId: c.id,
			scope,
			projectCwd: scope === "project" ? deps.cwd : null,
			domains: policy.allowedDomains,
			delivery: policy.defaultDelivery,
			envKeys: policy.allowedEnvKeys,
		});
		grantedConsumers.push({ kind: c.kind, id: c.id, grantId: g.grantId });
		if (c.kind === "mcp_server") serverIds.add(c.id);
		for (const sid of resolveServerIdsForConsumer(registry, c.id, policy.provider)) {
			if (c.kind === "mcp_server" || sid !== c.id) serverIds.add(sid);
		}
	}
	await sec.warmAccount?.(account.accountId);
	const allProviders = (await sec.accountStore.listAccounts()).accounts.map((a) => a.provider);
	recordKnownAccountProviders(deps.agentDir, allProviders);
	const dispose = sec.disposeMcpServer ?? ((sid: string) => hostMcpTransportPool.disposeServer(sid));
	const reloadedMcpServers = [...serverIds].sort();
	for (const sid of reloadedMcpServers) await dispose(sid);
	await sec.reloadMcpSessions?.(scope === "project" ? deps.cwd : undefined);
	sec.emitAccountsChanged?.({
		scope,
		revision: sec.grantService.getGeneration(),
		provider: policy.provider,
		accountId: account.accountId,
		grantId: grantedConsumers[0]?.grantId,
		status: "active",
	});
	return toolJson({
		granted: true,
		provider: policy.provider,
		scope,
		grantedConsumers,
		effectiveEnvKeys: [...policy.allowedEnvKeys],
		reloadedMcpServers,
	});
}

async function runCredentialGrant(deps: CredentialGrantToolDeps, rawParams: unknown) {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		return toolJson({ granted: false, error: "INVALID_ARGS" }, true);
	}
	const badKey = Object.keys(rawParams as Record<string, unknown>).find((k) => !ALLOWED_KEYS.has(k));
	if (badKey) return toolJson({ granted: false, error: "FORBIDDEN_FIELD", field: badKey }, true);
	const input = rawParams as { provider?: unknown; consumers?: unknown; reason?: unknown };
	if (input.reason !== undefined && typeof input.reason !== "string") {
		return toolJson({ granted: false, error: "INVALID_ARGS" }, true);
	}
	const parsedConsumers = parseConsumersInput(input.consumers);
	if (!parsedConsumers.ok) {
		return toolJson({ granted: false, error: "INVALID_ARGS", message: parsedConsumers.error }, true);
	}
	const rawProv = typeof input.provider === "string" ? input.provider.trim() : "";
	if (!rawProv || rawProv.length > 64 || hasControlChar(rawProv) || /[\\/]|(?:\.\.)/u.test(rawProv)) {
		return toolJson({ granted: false, error: "UNKNOWN_PROVIDER" }, true);
	}
	const policy = getTrustedProvider(canonicalizeProviderId(rawProv));
	if (!policy) {
		const safeProv = redactSecrets(rawProv, undefined, "[redacted]", { highEntropy: false }).slice(0, 64);
		return toolJson({ granted: false, error: "UNKNOWN_PROVIDER", provider: safeProv }, true);
	}
	const sec = deps.securityContext ?? getHostPluginSecurityContext(deps.agentDir);
	if (!sec) return toolJson({ granted: false, error: "SECURITY_CONTEXT_UNAVAILABLE" }, true);
	const registry = sec.registry ?? new PluginRegistryStore(deps.agentDir);
	const check = findAllowedConsumers(policy.provider, registry, parsedConsumers.consumers);
	if (!check.ok)
		return toolJson({ granted: false, error: "UNAUTHORIZED_CONSUMER", message: check.error }, true);
	const accounts = (await sec.accountStore.listAccounts(policy.provider)).accounts;
	const grants = sec.grantService.listGrants({ provider: policy.provider }).grants;
	const scopeHint = buildScopeHint(
		accounts.length > 0,
		grants,
		deps.cwd,
		new Set(check.consumers.map((c) => c.id)),
	);
	const spec = getScienceProvider(policy.provider);
	const credentialContext: PermissionCredentialContext = {
		provider: policy.provider,
		providerDisplayName: policy.displayName[0],
		hasStoredAccount: accounts.length > 0,
		...(scopeHint ? { existingAccountScopeHint: scopeHint } : {}),
		targetConsumers: check.consumers,
		allowedDomains: [...policy.allowedDomains],
		envKeys: [...policy.allowedEnvKeys],
		...(spec?.keyGuideUrl ? { keyGuideUrl: spec.keyGuideUrl } : {}),
	};
	let outcome: PermissionContextualOutcome | undefined;
	const reason = sanitizeReason(input.reason) || `授权使用 ${policy.displayName[0]} 凭据`;
	const allowed = await deps.confirm(`credential_grant:${policy.provider}`, reason, {
		kind: "other",
		explicit: true,
		sessionOnly: true,
		scenario: "credential_grant",
		allowDenyFeedback: true,
		projectName: basename(deps.cwd) || deps.cwd,
		credentialContext,
		onContextualOutcome: (next) => {
			outcome = next;
		},
	});
	if (!allowed) {
		const fb = outcome?.feedback ? { feedback: outcome.feedback } : {};
		return toolJson({ granted: false, mode: "keyless", provider: policy.provider, ...fb });
	}
	return applyGrant(deps, sec, registry, policy, check.consumers, outcome, spec?.keyGuideUrl);
}

/** Zero-secret Pi-native host tool allowing the agent to request managed provider credential grants inline. */
export function createCredentialGrantTool(deps: CredentialGrantToolDeps): ToolDefinition {
	return {
		name: REQUEST_CREDENTIAL_GRANT_TOOL,
		label: "Request credential grant",
		description: "Request an inline zero-secret credential authorization card for a trusted provider.",
		exposure: "deferred",
		namespace: { name: "domain.external-apps" },
		parameters: PARAMS,
		execute: (_toolCallId, rawParams) => runCredentialGrant(deps, rawParams),
	};
}

/** Inline Pi extension registering `request_credential_grant` in host-managed sessions. */
export const createCredentialGrantExtension = (deps: CredentialGrantToolDeps): InlineExtension => ({
	name: "plugin-credential-grant-tool",
	factory: (pi) => pi.registerTool(createCredentialGrantTool(deps)),
});
