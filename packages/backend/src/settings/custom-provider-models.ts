import type { CustomProviderInput, CustomProviderModelInput } from "@drone/shared";
import { isPlainObject as isObject, type JsonObject } from "./json-record";

function existingModelsById(entry: JsonObject | undefined): Map<string, JsonObject> {
	const map = new Map<string, JsonObject>();
	if (!entry || !Array.isArray(entry.models)) return map;
	for (const raw of entry.models) {
		if (isObject(raw) && typeof raw.id === "string" && raw.id.trim()) {
			map.set(raw.id.trim(), raw);
		}
	}
	return map;
}

function validateModelNumericFields(modelId: string, m: CustomProviderModelInput): void {
	for (const [field, value] of [
		["contextWindow", m.contextWindow],
		["maxTokens", m.maxTokens],
	] as const) {
		if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
			throw new Error(`模型 ${modelId} 的 ${field} 必须是正数`);
		}
	}
}

/**
 * 合并单条自定义模型配置：保留磁盘已有模型上的非表单管理字段（如 compat、thinkingLevelMap、cost、headers 等），
 * 以及表单未显式覆盖的可选属性（如 input / reasoning / contextWindow / maxTokens）。
 */
function mergeCustomModelEntry(m: CustomProviderModelInput, existing: JsonObject | undefined): JsonObject {
	const id = m.id.trim();
	validateModelNumericFields(id, m);
	const next: JsonObject = existing ? { ...existing, id } : { id };
	if (m.name !== undefined) {
		const trimmed = m.name.trim();
		if (trimmed) next.name = trimmed;
		else delete next.name;
	}
	if (m.reasoning === true) next.reasoning = true;
	else if (m.reasoning === false) delete next.reasoning;
	if (m.contextWindow !== undefined) next.contextWindow = Math.round(m.contextWindow);
	if (m.maxTokens !== undefined) next.maxTokens = Math.round(m.maxTokens);
	if (m.imageInput === true) next.input = ["text", "image"];
	else if (m.imageInput === false) delete next.input;
	return next;
}

const MANAGED_PROVIDER_FIELDS = ["name", "baseUrl", "api", "models"] as const;

export function assertModelsMeaningful(
	id: string,
	models: readonly { id: string }[],
	builtinIds: ReadonlySet<string>,
): void {
	if (models.length > 0 || builtinIds.has(id)) return;
	throw new Error(`${id} 不是内置 provider，留空模型列表无法使用；覆写内置 provider 请用其 ID 并留空模型`);
}

/** 校验并构建 models.json 自定义 provider 条目（add/update 共用），保留同名模型的 compat 与扩展字段。 */
export function buildCustomProviderEntry(input: CustomProviderInput, existingEntry?: JsonObject): JsonObject {
	if (!input.baseUrl.trim()) throw new Error("baseUrl 不能为空");
	if (!/^https?:\/\//i.test(input.baseUrl.trim())) {
		throw new Error("baseUrl 必须以 http(s):// 开头");
	}
	if (!input.api.trim()) throw new Error("api 协议不能为空");
	const models = input.models.filter((m) => m.id.trim());
	const existingModels = existingModelsById(existingEntry);
	return {
		...(input.name?.trim() ? { name: input.name.trim() } : {}),
		baseUrl: input.baseUrl.trim(),
		api: input.api.trim(),
		...(models.length > 0
			? {
					models: models.map((m) => mergeCustomModelEntry(m, existingModels.get(m.id.trim()))),
				}
			: {}),
	};
}

export function buildUpdatedCustomProviderEntry(
	input: CustomProviderInput,
	existing: JsonObject,
): JsonObject {
	const preserved = { ...existing };
	for (const field of MANAGED_PROVIDER_FIELDS) delete preserved[field];
	return { ...preserved, ...buildCustomProviderEntry(input, existing) };
}
