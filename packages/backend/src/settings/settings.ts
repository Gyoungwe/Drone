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
import { JsonStore } from "../json-store";
import {
	builtinProviders,
	clearAntigravityAcpCredentialsForProvider,
	getAgentDir,
	type ModelRuntime,
} from "../session-engine/sdk";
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
import { extractExecutorErrorFromAssistant } from "./provider-probe-error";

/** 内置 provider id 集合与需多步云交互认证（非单步 API Key 提示）的云提供商集合 */
const BUILTIN_PROVIDER_IDS = new Set(builtinProviders().map((p) => p.id));
const INTERACTIVE_CLOUD_AUTH_IDS = new Set(["google-vertex", "amazon-bedrock"]);
const cloudAuthField = (id: string, customIds: ReadonlySet<string>, login: unknown) =>
	!customIds.has(id) && INTERACTIVE_CLOUD_AUTH_IDS.has(id) && login ? { apiKeyLogin: true as const } : {};

/** drone 表单管理的字段（用户输入决定，可被清空删除）；其余顶层字段（pi 手写的 apiKey/headers/compat 等）更新时保留，防编辑丢配置 */
const MANAGED_PROVIDER_FIELDS = ["name", "baseUrl", "api", "models"] as const;

type JsonObject = Record<string, unknown>;

/** 联网刷新模型目录的整体超时（SDK fetchWithRetry 默认无超时，网络不可达时会一直挂） */
const NETWORK_REFRESH_TIMEOUT_MS = 15_000;
const PROVIDER_TEST_TIMEOUT_MS = 15_000;
const OPENAI_CODEX_PROBE_MODELS = ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-astra"] as const;

/** models.json 支持 JSONC 注释；写入时统一输出纯 JSON */
function stripJsonComments(raw: string): string {
	return raw.replaceAll(/\/\/[^\n"]*(?=\n)/g, "").replaceAll(/\/\*[\s\S]*?\*\//g, "");
}

/** auth/models 的 JsonStore：JSONC 读侧 + 损坏时 read 回退 {}（写入拒损坏由 update 保证，默认 0600 防密钥泄露） */
function jsonStoreFor(path: string, mode = 0o600): JsonStore<JsonObject> {
	const storageId =
		path.endsWith("/auth.json") || path.endsWith("\\auth.json") ? "agent-auth" : "agent-models";
	return new JsonStore<JsonObject>({
		path,
		storageId: storageId,
		defaultValue: () => ({}),
		mode,
		parse: (raw) => JSON.parse(stripJsonComments(raw)) as JsonObject,
	});
}

/** 纯读（损坏/缺失回退 {}）；写路径一律走 jsonStoreFor(...).update —— 损坏拒写防全量配置丢失 */
async function readJsonFile(path: string): Promise<JsonObject> {
	return jsonStoreFor(path).read();
}

/** Provider / 模型可视化配置服务：写 auth.json 与 models.json 后经 ModelRuntime.refresh() 生效。 */
export interface SettingsServicePort {
	listProviders(options?: ListProvidersOptions): Promise<ProviderInfo[]>;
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

	constructor(private readonly getRuntime: () => Promise<ModelRuntime>) {}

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

	private async refreshLocalModels(): Promise<void> {
		const runtime = await this.getRuntime();
		// Mutations are already durable; network catalog freshness must never block their IPC response.
		await runtime.refresh({ allowNetwork: false });
	}

	async listProviders(options?: ListProvidersOptions): Promise<ProviderInfo[]> {
		const runtime = await this.getRuntime();
		if (options?.forceNetwork) {
			// 用户显式刷新才联网；SDK 的目录请求无内置超时，这里兜底，超时抛错（UI 层回退到已加载的本地数据）
			const result = await runtime.refresh({
				allowNetwork: true,
				force: true,
				signal: AbortSignal.timeout(NETWORK_REFRESH_TIMEOUT_MS),
			});
			if (result.aborted) throw new Error("刷新模型目录超时，请检查网络后重试");
		} else {
			// 默认纯本地：内置目录 + models-store.json 缓存（refresh 的 allowNetwork 缺省为 true，必须显式关）
			await runtime.refresh({ allowNetwork: false });
		}
		const customs = await this.readCustomProviders();
		const customIds = customProviderIds(customs, BUILTIN_PROVIDER_IDS);
		const usage = await this.usage.collect();
		return runtime
			.getProviders()
			.map((provider) => {
				const status = runtime.getProviderAuthStatus(provider.id);
				const entry = customs[provider.id];
				const customEntry = customIds.has(provider.id) ? (entry as JsonObject) : undefined;
				return {
					id: provider.id,
					name: provider.name || provider.id,
					custom: customIds.has(provider.id),
					overridesBuiltin:
						(customIds.has(provider.id) &&
							typeof customEntry?.baseUrl === "string" &&
							BUILTIN_PROVIDER_IDS.has(provider.id)) ||
						undefined,
					configured: status.configured,
					authSource: status.source,
					authLabel: status.label,
					oauth: provider.auth.oauth
						? {
								loginLabel: provider.auth.oauth.loginLabel,
								isSubscription: provider.auth.oauth.isSubscription,
							}
						: undefined,
					...cloudAuthField(provider.id, customIds, provider.auth.apiKey?.login),
					...(customEntry
						? {
								baseUrl: typeof customEntry.baseUrl === "string" ? customEntry.baseUrl : undefined,
								api: typeof customEntry.api === "string" ? customEntry.api : undefined,
								customModels: [...customModelMeta(customEntry).values()].map(toCustomModelInput),
							}
						: {}),
					models: runtime
						.getModels(provider.id)
						.map((model) => describeModel(model, entry, usage, provider.id)),
				};
			})
			.sort((a, b) => Number(b.configured) - Number(a.configured) || a.id.localeCompare(b.id));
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

	/** 移除凭证：走 SDK logout（同步清理运行时内存态与 auth.json；直接删文件会让内存视图残留） */
	async removeCredential(providerId: string): Promise<void> {
		await (await this.getRuntime()).logout(providerId);
		await clearAntigravityAcpCredentialsForProvider(providerId);
		await this.refreshLocalModels();
	}

	/** 覆写内置 provider 时允许留空模型列表以沿用官方模型；全新自定义 provider 必须声明模型。 */
	private assertModelsMeaningful(id: string, models: readonly { id: string }[]): void {
		if (models.length > 0 || BUILTIN_PROVIDER_IDS.has(id)) return;
		throw new Error(
			`${id} 不是内置 provider，留空模型列表无法使用；覆写内置 provider（如 openai）请用其 ID 并留空模型，即沿用官方模型列表`,
		);
	}

	/** 校验并构建 models.json 条目（add/update 共用）；id 由调用方单独校验 */
	private buildCustomEntry(input: CustomProviderInput): JsonObject {
		if (!input.baseUrl.trim()) throw new Error("baseUrl 不能为空");
		if (!/^https?:\/\//i.test(input.baseUrl.trim())) {
			throw new Error("baseUrl 必须以 http(s):// 开头");
		}
		if (!input.api.trim()) throw new Error("api 协议不能为空");
		const models = input.models.filter((m) => m.id.trim());
		return {
			...(input.name?.trim() ? { name: input.name.trim() } : {}),
			baseUrl: input.baseUrl.trim(),
			api: input.api.trim(),
			...(models.length > 0
				? {
						models: models.map((m) => {
							for (const [field, value] of [
								["contextWindow", m.contextWindow],
								["maxTokens", m.maxTokens],
							] as const) {
								if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
									throw new Error(`模型 ${m.id.trim()} 的 ${field} 必须是正数`);
								}
							}
							return {
								id: m.id.trim(),
								...(m.name?.trim() ? { name: m.name.trim() } : {}),
								...(m.reasoning ? { reasoning: true } : {}),
								...(m.contextWindow ? { contextWindow: Math.round(m.contextWindow) } : {}),
								...(m.maxTokens ? { maxTokens: Math.round(m.maxTokens) } : {}),
								...(m.imageInput ? { input: ["text", "image"] } : {}),
							};
						}),
					}
				: {}),
		};
	}

	/** 写 models.json 自定义 provider；可选把 key 存进 auth.json */
	async addCustomProvider(input: CustomProviderInput): Promise<void> {
		const id = input.id.trim();
		if (!id) throw new Error("Provider ID 不能为空");
		if (!/^[a-z0-9][a-z0-9-_]*$/i.test(id)) throw new Error("Provider ID 只能包含字母、数字、-、_");

		this.assertModelsMeaningful(
			id,
			input.models.filter((m) => m.id.trim()),
		);

		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			providers[id] = this.buildCustomEntry(input);
			draft.providers = providers;
		});

		const apiKey = input.apiKey?.trim();
		if (apiKey) {
			await jsonStoreFor(this.authPath, 0o600).update((auth) => {
				auth[id] = { type: "api_key", key: apiKey };
			});
		}

		await this.refreshLocalModels();
	}

	/** 更新已存在的自定义 provider（ID 不可改；apiKey 留空保持不变） */
	async updateCustomProvider(input: CustomProviderUpdateInput): Promise<void> {
		const id = input.id.trim();
		if (!id) throw new Error("Provider ID 不能为空");

		this.assertModelsMeaningful(
			id,
			input.models.filter((m) => m.id.trim()),
		);
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			if (!(id in providers)) throw new Error(`自定义 provider 不存在：${id}`);
			// 保留 pi TUI 手写的、表单不管理的字段（apiKey/headers/compat/modelOverrides 等）；
			// 表单管理字段（name/baseUrl/api/models）以表单为准。
			const preserved = { ...(providers[id] as JsonObject) };
			for (const field of MANAGED_PROVIDER_FIELDS) delete preserved[field];
			providers[id] = { ...preserved, ...this.buildCustomEntry(input) };
			draft.providers = providers;
		});

		const apiKey = input.apiKey?.trim();
		if (apiKey) {
			await jsonStoreFor(this.authPath, 0o600).update((auth) => {
				auth[id] = { type: "api_key", key: apiKey };
			});
		}

		await this.refreshLocalModels();
	}

	/** 内置 provider 可选 baseUrl 覆写（空串回官方并保留 modelOverrides；apiKey 非空写 auth.json） */
	async setProviderBaseUrl(providerId: string, baseUrl: string, apiKey?: string): Promise<void> {
		const id = providerId.trim();
		if (!id) throw new Error("Provider ID 不能为空");
		if (!BUILTIN_PROVIDER_IDS.has(id)) {
			throw new Error(`${id} 不是内置 provider，请改用「自定义 Provider」配置`);
		}
		const trimmedBase = baseUrl.trim();
		if (trimmedBase && !/^https?:\/\//i.test(trimmedBase)) {
			throw new Error("baseUrl 必须以 http(s):// 开头");
		}
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			const entry = providers[id] as JsonObject | undefined;
			if (trimmedBase) {
				providers[id] = { ...entry, baseUrl: trimmedBase };
			} else if (entry) {
				const kept = keepOverridesOnly(entry);
				if (kept) providers[id] = kept;
				else delete providers[id];
			}
			draft.providers = providers;
		});

		const trimmedKey = apiKey?.trim();
		if (trimmedKey) {
			await jsonStoreFor(this.authPath, 0o600).update((auth) => {
				auth[id] = { type: "api_key", key: trimmedKey };
			});
		}

		await this.refreshLocalModels();
	}

	async removeCustomProvider(providerId: string): Promise<void> {
		const data = await readJsonFile(this.modelsJsonPath);
		const providers = (data.providers as JsonObject | undefined) ?? {};
		if (providerId in providers) {
			await jsonStoreFor(this.modelsJsonPath).update((draft) => {
				const p = (draft.providers as JsonObject | undefined) ?? {};
				delete p[providerId];
				draft.providers = p;
			});
		}
		const auth = await readJsonFile(this.authPath);
		if (providerId in auth) {
			await jsonStoreFor(this.authPath, 0o600).update((draft) => {
				delete draft[providerId];
			});
		}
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

	/**
	 * 同步上游模型列表并合并落盘到 models.json（保留已有覆写），随后刷新本地运行时模型目录。
	 */
	async syncProviderModels(input: SyncProviderModelsInput): Promise<SyncProviderModelsResult> {
		return syncUpstreamProviderModels(
			{
				builtinIds: BUILTIN_PROVIDER_IDS,
				readAuth: () => readJsonFile(this.authPath),
				readModels: () => readJsonFile(this.modelsJsonPath),
				updateModels: (mutator) => jsonStoreFor(this.modelsJsonPath).update(mutator),
				updateAuth: (mutator) => jsonStoreFor(this.authPath, 0o600).update(mutator),
				refreshLocalModels: () => this.refreshLocalModels(),
				getModelCount: async (providerId) => (await this.getRuntime()).getModels(providerId).length,
			},
			input,
		);
	}

	/** 真实发一个最小请求验证凭证可用 */
	async testProvider(providerId: string, modelId?: string): Promise<ProviderTestResult> {
		const runtime = await this.getRuntime();
		const status = runtime.getProviderAuthStatus(providerId);
		if (!status.configured) return { ok: false, error: "未配置凭证" };
		const models = runtime.getModels(providerId);
		const model = modelId
			? runtime.getModel(providerId, modelId)
			: ((providerId === "openai-codex"
					? OPENAI_CODEX_PROBE_MODELS.map((id) => models.find((candidate) => candidate.id === id)).find(
							Boolean,
						)
					: undefined) ?? models[0]);
		if (!model) return { ok: false, error: "该 provider 下没有可用模型" };
		const controller = new AbortController();
		let timeout: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<never>((_resolve, reject) => {
			timeout = setTimeout(() => {
				controller.abort();
				reject(new Error("连接测试超时（15 秒）"));
			}, PROVIDER_TEST_TIMEOUT_MS);
		});
		try {
			const response = await Promise.race([
				runtime.completeSimple(
					model,
					{ messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
					{ signal: controller.signal, timeoutMs: PROVIDER_TEST_TIMEOUT_MS, maxRetries: 0 },
				),
				deadline,
			]);
			if (controller.signal.aborted) return { ok: false, modelId: model.id, error: "连接测试超时（15 秒）" };
			if (response.stopReason === "aborted") return { ok: false, modelId: model.id, error: "模型请求已中断" };
			if (response.stopReason === "error") {
				return { ok: false, modelId: model.id, error: response.errorMessage || "模型请求失败" };
			}
			// 拦截 agy acp 将执行器报错塞入正常文本或空回复导致的假绿灯
			const executorError = extractExecutorErrorFromAssistant(response, { requireNonEmptyReply: true });
			if (executorError) return { ok: false, modelId: model.id, error: executorError };
			return { ok: true, modelId: model.id };
		} catch (error) {
			const message = controller.signal.aborted
				? "连接测试超时（15 秒）"
				: error instanceof Error
					? error.message
					: String(error);
			return { ok: false, modelId: model.id, error: message };
		} finally {
			clearTimeout(timeout);
		}
	}
}
