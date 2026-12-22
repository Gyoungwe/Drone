import { join } from "node:path";
import type {
	CustomProviderInput,
	CustomProviderUpdateInput,
	ListProvidersOptions,
	ProviderInfo,
	ProviderModelOverrideInput,
	ProviderTestResult,
	SyncProviderModelsInput,
	SyncProviderModelsResult,
} from "@drone/shared";
import { createLogger } from "../log";
import {
	ANTIGRAVITY_PROVIDER_ID,
	hasDroneAgyLogin,
	normalizeAntigravityProviderId,
} from "../session-engine/antigravity-cli-login";
import { detectAntigravityStatus } from "../session-engine/antigravity-local";
import { readLastAgyModelsError } from "../session-engine/provider-entries";
import { builtinProviders, getAgentDir, type ModelRuntime } from "../session-engine/sdk";
import {
	type AntigravityListState,
	antigravityFallbackModelInfos,
	assertAntigravitySyncReady,
	assertSyncCatalogHealthy,
	cleanupAntigravityLogout,
	resolveAntigravityAuthView,
	resolveAntigravityListState,
	resolveProviderProbeCandidates,
	runNetworkModelRefresh,
} from "./antigravity-auth-compat";
import {
	assertModelsMeaningful,
	buildCustomProviderEntry,
	buildUpdatedCustomProviderEntry,
} from "./custom-provider-models";
import { type JsonObject, jsonStoreFor, readJsonFile } from "./jsonc";
import { ProviderCatalogCache } from "./provider-catalog-cache";
import {
	applyModelOverride,
	customModelMeta,
	customProviderIds,
	describeModel,
	keepOverridesOnly,
	ModelUsageIndex,
	toCustomModelInput,
} from "./provider-model-overrides";
import { syncUpstreamProviderModels } from "./provider-model-sync";
import { extractExecutorErrorFromAssistant, planProviderProbe } from "./provider-probe-error";

/** 内置 provider id 集合与需多步云交互认证（非单步 API Key 提示）的云提供商集合 */
const BUILTIN_PROVIDER_IDS = new Set(builtinProviders().map((p) => p.id));
const INTERACTIVE_CLOUD_AUTH_IDS = new Set(["google-vertex", "amazon-bedrock"]);
const cloudAuthField = (id: string, customIds: ReadonlySet<string>, login: unknown) =>
	!customIds.has(id) && INTERACTIVE_CLOUD_AUTH_IDS.has(id) && login ? { apiKeyLogin: true as const } : {};

const NETWORK_REFRESH_TIMEOUT_MS = 15_000;

const settingsLog = createLogger("settings");
/** Provider / 模型可视化配置服务：写 auth.json 与 models.json 后经 ModelRuntime.refresh() 生效。 */
export interface SettingsServicePort {
	listProviders(options?: ListProvidersOptions): Promise<ProviderInfo[]>;
	getCatalogError?(): Promise<string | undefined>;
	invalidateCatalogCache?(): void;
	saveApiKey(providerId: string, key: string): Promise<void>;
	removeCredential(providerId: string): Promise<void>;
	addCustomProvider(input: CustomProviderInput): Promise<void>;
	updateCustomProvider(input: CustomProviderUpdateInput): Promise<void>;
	removeCustomProvider(providerId: string): Promise<void>;
	setProviderBaseUrl(providerId: string, baseUrl: string, apiKey?: string): Promise<void>;
	testProvider(providerId: string, modelId?: string): Promise<ProviderTestResult>;
	setProviderModelOverride(input: ProviderModelOverrideInput): Promise<void>;
	syncProviderModels(input: SyncProviderModelsInput): Promise<SyncProviderModelsResult>;
}

export class SettingsService implements SettingsServicePort {
	private readonly usage = new ModelUsageIndex(() => join(getAgentDir(), "sessions"));
	private readonly catalogCache = new ProviderCatalogCache();

	constructor(
		private readonly getRuntime: () => Promise<ModelRuntime>,
		private readonly detectAntigravity: () => Promise<{ account: string | null }> = () =>
			detectAntigravityStatus({ includeVersion: false }),
		private readonly hasDroneLogin: (agentDir: string) => boolean = hasDroneAgyLogin,
	) {}

	private get authPath(): string {
		return join(getAgentDir(), "auth.json");
	}
	private get modelsJsonPath(): string {
		return join(getAgentDir(), "models.json");
	}
	private async readCustomProviders(): Promise<JsonObject> {
		const data = await readJsonFile(this.modelsJsonPath);
		return (data.providers as JsonObject | undefined) ?? {};
	}
	invalidateCatalogCache = (): void => this.catalogCache.invalidate();
	private async withCatalogInvalidation<T>(task: () => Promise<T>): Promise<T> {
		this.catalogCache.invalidate();
		try {
			return await task();
		} finally {
			this.catalogCache.invalidate();
		}
	}
	private refreshLocalModels = (): Promise<void> =>
		this.withCatalogInvalidation(async () => {
			await (await this.getRuntime()).refresh({ allowNetwork: false });
		});
	private refreshNetworkModels = (targetProviderId?: string): Promise<void> =>
		this.withCatalogInvalidation(async () => {
			const params = {
				runtime: await this.getRuntime(),
				agentDir: getAgentDir(),
				hasDroneLogin: this.hasDroneLogin,
				timeoutMs: NETWORK_REFRESH_TIMEOUT_MS,
				targetProviderId,
			};
			await runNetworkModelRefresh(params);
		});

	private toProviderInfo(
		runtime: ModelRuntime,
		provider: ReturnType<ModelRuntime["getProviders"]>[number],
		customs: JsonObject,
		customIds: ReadonlySet<string>,
		usage: Awaited<ReturnType<ModelUsageIndex["collect"]>>,
		agyState: AntigravityListState,
	): ProviderInfo {
		const rawStatus = runtime.getProviderAuthStatus(provider.id);
		const isAgy = provider.id === ANTIGRAVITY_PROVIDER_ID;
		const { configured, authSource, authLabel } = isAgy
			? resolveAntigravityAuthView(rawStatus, agyState.compat, agyState.account, agyState)
			: { configured: rawStatus.configured, authSource: rawStatus.source, authLabel: rawStatus.label };
		const entry = customs[provider.id];
		const customEntry = customIds.has(provider.id) ? (entry as JsonObject) : undefined;
		const runtimeModels = runtime
			.getModels(provider.id)
			.map((model) => describeModel(model, entry, usage, provider.id));
		const models =
			isAgy && configured && runtimeModels.length === 0 ? antigravityFallbackModelInfos() : runtimeModels;
		return {
			id: provider.id,
			name: provider.name || provider.id,
			custom: customIds.has(provider.id),
			overridesBuiltin:
				(customIds.has(provider.id) &&
					typeof customEntry?.baseUrl === "string" &&
					BUILTIN_PROVIDER_IDS.has(provider.id)) ||
				undefined,
			configured,
			authSource,
			authLabel,
			oauth: provider.auth.oauth
				? { loginLabel: provider.auth.oauth.loginLabel, isSubscription: provider.auth.oauth.isSubscription }
				: undefined,
			...cloudAuthField(provider.id, customIds, provider.auth.apiKey?.login),
			...(customEntry && {
				baseUrl: typeof customEntry.baseUrl === "string" ? customEntry.baseUrl : undefined,
				api: typeof customEntry.api === "string" ? customEntry.api : undefined,
				customModels: [...customModelMeta(customEntry).values()].map(toCustomModelInput),
			}),
			models,
		};
	}

	async getCatalogError(): Promise<string | undefined> {
		return (await this.getRuntime()).getError?.()?.trim() || undefined;
	}
	private async buildProviderList(forceNetwork: boolean): Promise<ProviderInfo[]> {
		const runtime = await this.getRuntime();
		if (forceNetwork) await this.refreshNetworkModels();
		else await runtime.refresh({ allowNetwork: false });
		const catalogErr = runtime.getError?.();
		if (catalogErr) settingsLog.warn("model catalog error", { error: catalogErr });
		const [customs, usage] = await Promise.all([this.readCustomProviders(), this.usage.collect()]);
		const customIds = customProviderIds(customs, BUILTIN_PROVIDER_IDS);
		const providers = runtime.getProviders();
		const agyState = await resolveAntigravityListState({
			runtime,
			providers,
			authPath: this.authPath,
			agentDir: getAgentDir(),
			hasDroneLogin: this.hasDroneLogin,
			detectAntigravity: this.detectAntigravity,
		});
		return providers
			.map((p) => this.toProviderInfo(runtime, p, customs, customIds, usage, agyState))
			.sort((a, b) => Number(b.configured) - Number(a.configured) || a.id.localeCompare(b.id));
	}
	async listProviders(options?: ListProvidersOptions): Promise<ProviderInfo[]> {
		if (options?.forceNetwork) return this.buildProviderList(true);
		return this.catalogCache.getOrLoad(getAgentDir(), () => this.buildProviderList(false));
	}

	/** 保存 API key 到 auth.json（chmod 0600），立即生效 */
	async saveApiKey(providerId: string, key: string): Promise<void> {
		const trimmed = key.trim();
		if (!trimmed) throw new Error("API key 不能为空");
		await jsonStoreFor(this.authPath, 0o600).update((auth) => {
			auth[providerId] = { type: "api_key", key: trimmed };
		});
		await this.refreshLocalModels();
	}

	/** 移除凭证：走 SDK logout，并对 antigravity 在 finally 中彻底清理隔离目录与旧兼容键。 */
	async removeCredential(rawProviderId: string): Promise<void> {
		const id = normalizeAntigravityProviderId(rawProviderId);
		if (id !== ANTIGRAVITY_PROVIDER_ID) {
			await (await this.getRuntime()).logout(id);
			return this.refreshLocalModels();
		}
		try {
			await (await this.getRuntime()).logout(id);
		} finally {
			await cleanupAntigravityLogout(getAgentDir(), this.authPath);
			await this.refreshLocalModels();
		}
	}
	private assertModelsMeaningful(id: string, models: readonly { id: string }[]): void {
		assertModelsMeaningful(id, models, BUILTIN_PROVIDER_IDS);
	}
	private buildCustomEntry = (input: CustomProviderInput, existing?: JsonObject): JsonObject =>
		buildCustomProviderEntry(input, existing);
	private async saveOptionalApiKey(providerId: string, rawKey?: string): Promise<void> {
		const trimmed = rawKey?.trim();
		if (trimmed)
			await jsonStoreFor(this.authPath, 0o600).update((a) => {
				a[providerId] = { type: "api_key", key: trimmed };
			});
	}
	async addCustomProvider(input: CustomProviderInput): Promise<void> {
		const id = input.id.trim();
		if (!id) throw new Error("Provider ID 不能为空");
		if (!/^[a-z0-9][a-z0-9-_]*$/i.test(id)) throw new Error("Provider ID 只能包含字母、数字、-、_");
		assertModelsMeaningful(
			id,
			input.models.filter((m) => m.id.trim()),
			BUILTIN_PROVIDER_IDS,
		);
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			providers[id] = buildCustomProviderEntry(input, providers[id] as JsonObject | undefined);
			draft.providers = providers;
		});
		await this.saveOptionalApiKey(id, input.apiKey);
		await this.refreshLocalModels();
	}
	async updateCustomProvider(input: CustomProviderUpdateInput): Promise<void> {
		const id = input.id.trim();
		if (!id) throw new Error("Provider ID 不能为空");
		assertModelsMeaningful(
			id,
			input.models.filter((m) => m.id.trim()),
			BUILTIN_PROVIDER_IDS,
		);
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			if (!(id in providers)) throw new Error(`自定义 provider 不存在：${id}`);
			providers[id] = buildUpdatedCustomProviderEntry(input, providers[id] as JsonObject);
			draft.providers = providers;
		});
		await this.saveOptionalApiKey(id, input.apiKey);
		await this.refreshLocalModels();
	}
	async setProviderBaseUrl(providerId: string, baseUrl: string, apiKey?: string): Promise<void> {
		const id = providerId.trim();
		if (!id) throw new Error("Provider ID 不能为空");
		if (!BUILTIN_PROVIDER_IDS.has(id))
			throw new Error(`${id} 不是内置 provider，请改用「自定义 Provider」配置`);
		const trimmedBase = baseUrl.trim();
		if (trimmedBase && !/^https?:\/\//i.test(trimmedBase)) throw new Error("baseUrl 必须以 http(s):// 开头");
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			const entry = providers[id] as JsonObject | undefined;
			if (trimmedBase) providers[id] = { ...entry, baseUrl: trimmedBase };
			else if (entry) {
				const kept = keepOverridesOnly(entry);
				if (kept) providers[id] = kept;
				else delete providers[id];
			}
			draft.providers = providers;
		});
		await this.saveOptionalApiKey(id, apiKey);
		await this.refreshLocalModels();
	}
	async removeCustomProvider(providerId: string): Promise<void> {
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = draft.providers as JsonObject | undefined;
			if (providers && providerId in providers) {
				delete providers[providerId];
				draft.providers = providers;
			}
		});
		await jsonStoreFor(this.authPath, 0o600).update((draft) => {
			if (providerId in draft) delete draft[providerId];
		});
		await this.refreshLocalModels();
	}

	/** 单模型属性覆写（图片输入 / 上下文窗口 / 最大输出）；模型须在运行时可见 */
	async setProviderModelOverride(input: ProviderModelOverrideInput): Promise<void> {
		if (!(await this.getRuntime()).getModel(input.providerId, input.modelId)) {
			throw new Error(`模型不存在：${input.providerId}/${input.modelId}`);
		}
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			applyModelOverride(providers, input);
			draft.providers = providers;
		});
		await this.refreshLocalModels();
	}

	/** 同步上游模型列表并合并落盘到 models.json（保留已有覆写），随后刷新本地运行时模型目录。 */
	async syncProviderModels(input: SyncProviderModelsInput): Promise<SyncProviderModelsResult> {
		const providerId = normalizeAntigravityProviderId(input.providerId);
		const runtime = await this.getRuntime();
		assertAntigravitySyncReady(runtime, providerId, input.baseUrl, getAgentDir(), this.hasDroneLogin);
		const result = await this.withCatalogInvalidation(() =>
			syncUpstreamProviderModels(
				{
					builtinIds: BUILTIN_PROVIDER_IDS,
					readAuth: () => readJsonFile(this.authPath),
					readModels: () => readJsonFile(this.modelsJsonPath),
					updateModels: (mutator) => jsonStoreFor(this.modelsJsonPath).update(mutator),
					updateAuth: (mutator) => jsonStoreFor(this.authPath, 0o600).update(mutator),
					refreshLocalModels: () => this.refreshLocalModels(),
					refreshNetworkModels: (id) => this.refreshNetworkModels(id),
					getModelCount: async (id) => (await this.getRuntime()).getModels(id).length,
				},
				{ ...input, providerId },
			),
		);
		assertSyncCatalogHealthy({
			providerId,
			total: result.total,
			agyError: readLastAgyModelsError(getAgentDir()),
			catalogError: runtime.getError?.(),
		});
		return result;
	}

	/** 真实发一个最小请求验证凭证可用 */
	async testProvider(rawProviderId: string, modelId?: string): Promise<ProviderTestResult> {
		const providerId = normalizeAntigravityProviderId(rawProviderId);
		const runtime = await this.getRuntime();
		const probe = await resolveProviderProbeCandidates({
			runtime,
			providerId,
			authPath: this.authPath,
			agentDir: getAgentDir(),
			hasDroneLogin: this.hasDroneLogin,
		});
		if (!probe.ok) return probe;
		const preferred = modelId
			? (runtime.getModel(providerId, modelId) ?? probe.models.find((m) => m.id === modelId))
			: undefined;
		const plan = planProviderProbe(providerId, probe.models, preferred);
		if (!plan.model) return { ok: false, error: "该 provider 下没有可用模型" };
		const { model, timeoutMs, timeoutLabel, reasoning, onPayload } = plan;
		const controller = new AbortController();
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_r, reject) => {
			timeout = setTimeout(() => {
				controller.abort();
				reject(new Error(timeoutLabel));
			}, timeoutMs);
		});
		try {
			const response = await Promise.race([
				runtime.completeSimple(
					model,
					{ messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
					{
						signal: controller.signal,
						timeoutMs,
						maxRetries: 0,
						reasoning,
						...(onPayload ? { onPayload } : {}),
					},
				),
				deadline,
			]);
			if (controller.signal.aborted) return { ok: false, modelId: model.id, error: timeoutLabel };
			if (response.stopReason === "aborted") return { ok: false, modelId: model.id, error: "模型请求已中断" };
			if (response.stopReason === "error")
				return { ok: false, modelId: model.id, error: response.errorMessage || "模型请求失败" };
			const executorError = extractExecutorErrorFromAssistant(response, { requireNonEmptyReply: true });
			return executorError
				? { ok: false, modelId: model.id, error: executorError }
				: { ok: true, modelId: model.id };
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			return { ok: false, modelId: model.id, error: controller.signal.aborted ? timeoutLabel : errMsg };
		} finally {
			clearTimeout(timeout);
		}
	}
}
