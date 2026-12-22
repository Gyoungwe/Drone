import type { ProviderInfo } from "@drone/shared";
import { REDACTED, redactSecrets } from "@gyoungwe/drone-contracts";
import { extractEmailFromIdToken } from "../session-engine/antigravity-account";
import {
	ANTIGRAVITY_PROVIDER_ID,
	clearDroneAgyLogin,
	LEGACY_ANTIGRAVITY_PROVIDER_ID,
} from "../session-engine/antigravity-cli-login";
import { resolveLocalAgyBinary } from "../session-engine/antigravity-local";
import { clearLastAgyModelsError } from "../session-engine/provider-entries";
import type { ModelRuntime } from "../session-engine/sdk";
import { jsonStoreFor, readJsonFile } from "./jsonc";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export const ANTIGRAVITY_LOGIN_REQUIRED_ERROR =
	"Google Antigravity 尚未在 Drone 中完成授权，请点击「登录 Google Antigravity」";
export const ANTIGRAVITY_SYNC_LOGIN_REQUIRED_ERROR =
	"请先点击「登录 Google Antigravity」完成授权后再同步模型";

export interface AntigravityAuthCompatResult {
	readonly configured: boolean;
	readonly source?: ProviderInfo["authSource"];
	readonly account?: string | null;
	readonly keyName?: typeof ANTIGRAVITY_PROVIDER_ID | typeof LEGACY_ANTIGRAVITY_PROVIDER_ID;
}

function extractCredentialAccount(entry: Record<string, unknown>): string | null {
	for (const field of ["email", "account", "accountEmail"] as const) {
		const raw = entry[field];
		if (typeof raw === "string" && EMAIL_RE.test(raw.trim())) return raw.trim();
	}
	return extractEmailFromIdToken(entry.id_token ?? entry.idToken);
}

function parseCredentialEntry(
	raw: unknown,
): { source: ProviderInfo["authSource"]; account: string | null } | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (rec.type === "oauth") {
		const hasAccess = typeof rec.access === "string" && rec.access.trim().length > 0;
		const hasRefresh = typeof rec.refresh === "string" && rec.refresh.trim().length > 0;
		if (!hasAccess && !hasRefresh) return null;
		return { source: "oauth", account: extractCredentialAccount(rec) };
	}
	if (rec.type === "api_key") {
		if (typeof rec.key !== "string" || !rec.key.trim()) return null;
		return { source: "api_key", account: extractCredentialAccount(rec) };
	}
	return null;
}

/**
 * Read-only compatibility lookup for native Pi `auth.json` entries:
 * checks canonical `antigravity` first, then falls back to native Pi `google-antigravity`
 * without mutating the user's `auth.json`.
 */
export async function readAntigravityAuthCompat(authPath: string): Promise<AntigravityAuthCompatResult> {
	const data = await readJsonFile(authPath);
	for (const keyName of [ANTIGRAVITY_PROVIDER_ID, LEGACY_ANTIGRAVITY_PROVIDER_ID] as const) {
		const parsed = parseCredentialEntry(data[keyName]);
		if (parsed) {
			return {
				configured: true,
				source: parsed.source,
				account: parsed.account,
				keyName,
			};
		}
	}
	return { configured: false };
}

const DEFAULT_ANTIGRAVITY_CATALOG = [
	{
		id: "gemini-2.5-pro",
		name: "Gemini 2.5 Pro",
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		reasoning: true,
		imageInput: true,
	},
	{
		id: "claude-sonnet-4",
		name: "Claude Sonnet 4",
		contextWindow: 200_000,
		maxTokens: 64_000,
		reasoning: true,
		imageInput: true,
	},
] as const;

/** Default multimodal recommended catalog when Antigravity is authorized but local CLI catalog is empty. */
export function antigravityFallbackModelInfos(): ProviderInfo["models"] {
	return DEFAULT_ANTIGRAVITY_CATALOG.map((m) => ({
		id: m.id,
		name: m.name,
		reasoning: m.reasoning,
		imageInput: m.imageInput,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		costInput: 0,
		costOutput: 0,
		lastUsedAt: null,
	}));
}

type RuntimeModel = ReturnType<ModelRuntime["getModels"]>[number];

export function isAgyStreamRuntime(runtimeModels: readonly Pick<RuntimeModel, "api">[]): boolean {
	return runtimeModels.some((m) => m.api === "agy-stream");
}

export interface AntigravityListState {
	readonly compat: AntigravityAuthCompatResult;
	readonly account: string | null;
	readonly agyStream: boolean;
	readonly hasDroneLogin: boolean;
}

export async function resolveAntigravityListState(params: {
	runtime: ModelRuntime;
	providers: ReturnType<ModelRuntime["getProviders"]>;
	authPath: string;
	agentDir: string;
	hasDroneLogin: (agentDir: string) => boolean;
	detectAntigravity: () => Promise<{ account: string | null }>;
}): Promise<AntigravityListState> {
	const { runtime, providers, authPath, agentDir, hasDroneLogin, detectAntigravity } = params;
	const compat = await readAntigravityAuthCompat(authPath);
	const hasProvider = providers.some((p) => p.id === ANTIGRAVITY_PROVIDER_ID);
	const agyStream = hasProvider && isAgyStreamRuntime(runtime.getModels(ANTIGRAVITY_PROVIDER_ID));
	const droneLoggedIn = agyStream ? hasDroneLogin(agentDir) : false;
	const configured =
		hasProvider &&
		(agyStream
			? droneLoggedIn
			: runtime.getProviderAuthStatus(ANTIGRAVITY_PROVIDER_ID).configured || compat.configured);
	const account = configured
		? ((await detectAntigravity()
				.then((detected) => detected.account)
				.catch(() => null)) ??
			(agyStream ? null : compat.account) ??
			null)
		: null;
	return { compat, account, agyStream, hasDroneLogin: droneLoggedIn };
}

export function resolveAntigravityAuthView(
	rawStatus: { configured: boolean; source?: ProviderInfo["authSource"]; label?: string },
	agyCompat: AntigravityAuthCompatResult,
	agyAccount: string | null,
	options?: { agyStream?: boolean; hasDroneLogin?: boolean },
): { configured: boolean; authSource?: ProviderInfo["authSource"]; authLabel?: string } {
	if (options?.agyStream) {
		if (!options.hasDroneLogin) {
			return { configured: false, authSource: undefined, authLabel: undefined };
		}
		return {
			configured: true,
			authSource: "oauth",
			authLabel: agyAccount ? `OAuth · ${agyAccount}` : "OAuth",
		};
	}
	const configured = rawStatus.configured || agyCompat.configured;
	const authSource = rawStatus.configured ? rawStatus.source : agyCompat.source;
	const authLabel =
		configured && agyAccount
			? `OAuth · ${agyAccount}`
			: rawStatus.configured
				? rawStatus.label
				: configured
					? authSource === "api_key"
						? "API Key"
						: "OAuth"
					: rawStatus.label;
	return { configured, authSource, authLabel };
}

export function assertAntigravitySyncReady(
	runtime: ModelRuntime,
	providerId: string,
	baseUrl: string | undefined,
	agentDir: string,
	hasDroneLogin: (agentDir: string) => boolean,
): void {
	if (providerId !== ANTIGRAVITY_PROVIDER_ID || baseUrl?.trim()) return;
	if (isAgyStreamRuntime(runtime.getModels(providerId)) && !hasDroneLogin(agentDir)) {
		throw new Error(ANTIGRAVITY_SYNC_LOGIN_REQUIRED_ERROR);
	}
}

export function planNetworkRefresh(params: {
	runtime: ModelRuntime;
	agentDir: string;
	hasDroneLogin: (agentDir: string) => boolean;
	targetProviderId?: string;
}): { skipAgy: boolean; providers?: string[] } {
	const { runtime, agentDir, hasDroneLogin, targetProviderId } = params;
	const agyModels = typeof runtime.getModels === "function" ? runtime.getModels(ANTIGRAVITY_PROVIDER_ID) : [];
	const skipAgy = isAgyStreamRuntime(agyModels) && !hasDroneLogin(agentDir);
	if (targetProviderId) {
		return {
			skipAgy,
			providers: targetProviderId === ANTIGRAVITY_PROVIDER_ID && skipAgy ? [] : [targetProviderId],
		};
	}
	if (!skipAgy) return { skipAgy: false };
	const allProviders = typeof runtime.getProviders === "function" ? runtime.getProviders() : [];
	return {
		skipAgy: true,
		providers: allProviders.map((p) => p.id).filter((id) => id !== ANTIGRAVITY_PROVIDER_ID),
	};
}

export async function runNetworkModelRefresh(params: {
	runtime: ModelRuntime;
	agentDir: string;
	hasDroneLogin: (agentDir: string) => boolean;
	timeoutMs: number;
	targetProviderId?: string;
}): Promise<void> {
	const { runtime, agentDir, hasDroneLogin, timeoutMs, targetProviderId } = params;
	const { skipAgy, providers } = planNetworkRefresh({ runtime, agentDir, hasDroneLogin, targetProviderId });
	if (skipAgy && !targetProviderId) {
		await runtime.refresh({ allowNetwork: false, providers: [ANTIGRAVITY_PROVIDER_ID] });
	}
	if (providers?.length === 0) return;
	const isAgyTarget =
		targetProviderId === ANTIGRAVITY_PROVIDER_ID ||
		(providers?.length === 1 && providers[0] === ANTIGRAVITY_PROVIDER_ID);
	const effectiveTimeoutMs = isAgyTarget ? Math.max(timeoutMs, 35_000) : timeoutMs;
	const result = await runtime.refresh({
		allowNetwork: true,
		force: true,
		...(providers ? { providers } : {}),
		signal: AbortSignal.timeout(effectiveTimeoutMs),
	});
	if (result.aborted) throw new Error("刷新模型目录超时，请检查网络后重试");
}

export async function resolveProviderProbeCandidates(params: {
	runtime: ModelRuntime;
	providerId: string;
	authPath: string;
	agentDir: string;
	hasDroneLogin: (agentDir: string) => boolean;
}): Promise<{ ok: true; models: readonly RuntimeModel[] } | { ok: false; error: string }> {
	const { runtime, providerId, authPath, agentDir, hasDroneLogin } = params;
	const isAgy = providerId === ANTIGRAVITY_PROVIDER_ID;
	const runtimeModels = runtime.getModels(providerId);
	const agyStream = isAgy && isAgyStreamRuntime(runtimeModels);
	if (agyStream && !hasDroneLogin(agentDir)) {
		return { ok: false, error: ANTIGRAVITY_LOGIN_REQUIRED_ERROR };
	}
	const configured =
		agyStream ||
		runtime.getProviderAuthStatus(providerId).configured ||
		(isAgy && (await readAntigravityAuthCompat(authPath)).configured);
	if (!configured) return { ok: false, error: "未配置凭证" };
	const models = isAgy && runtimeModels.length === 0 ? antigravityFallbackRuntimeModels() : runtimeModels;
	return { ok: true, models };
}

/** Remove Drone's Antigravity sentinel and expired legacy `google-antigravity` key without touching other providers. */
export async function removeAntigravityAuthKeys(authPath: string): Promise<void> {
	await jsonStoreFor(authPath, 0o600).update((auth) => {
		delete auth[ANTIGRAVITY_PROVIDER_ID];
		delete auth[LEGACY_ANTIGRAVITY_PROVIDER_ID];
	});
}

export async function cleanupAntigravityLogout(agentDir: string, authPath: string): Promise<void> {
	clearLastAgyModelsError(agentDir);
	try {
		await clearDroneAgyLogin(agentDir, { runCliLogout: true, agyBin: resolveLocalAgyBinary() });
	} finally {
		await removeAntigravityAuthKeys(authPath);
	}
}

export function sanitizeCatalogError(raw?: string): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	return redactSecrets(trimmed, undefined, REDACTED, { highEntropy: false }).trim() || undefined;
}

export function assertSyncCatalogHealthy(params: {
	providerId: string;
	total: number;
	agyError?: string;
	catalogError?: string;
}): void {
	if (params.providerId === ANTIGRAVITY_PROVIDER_ID && params.agyError) throw new Error(params.agyError);
	const safeCatalogError = sanitizeCatalogError(params.catalogError);
	if (params.total === 0 && safeCatalogError) throw new Error(safeCatalogError);
}

/** Minimal runtime model descriptors so `testProvider("antigravity")` can probe even without local CLI models. */
export function antigravityFallbackRuntimeModels(): RuntimeModel[] {
	return DEFAULT_ANTIGRAVITY_CATALOG.map(
		(m) =>
			({
				id: m.id,
				name: m.name,
				provider: ANTIGRAVITY_PROVIDER_ID,
				api: "agy-stream",
				baseUrl: "https://antigravity.google",
				input: ["text", "image"],
				reasoning: m.reasoning,
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}) as RuntimeModel,
	);
}
