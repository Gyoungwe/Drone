import { hasAsciiControlChars } from "../services/skill-url-parse";
import { isPlainObject as isObject, type JsonObject } from "./json-record";

export interface SyncedUpstreamModel {
	id: string;
	name?: string;
	contextWindow?: number;
	imageInput?: boolean;
	reasoning?: boolean;
}

const MAX_SYNCED_MODELS = 500;
const CONTEXT_WINDOW_KEYS = [
	"context_window",
	"max_input_tokens",
	"context_length",
	"max_model_len",
	"n_ctx",
	"n_ctx_train",
] as const;
const META_CONTEXT_WINDOW_KEYS = ["n_ctx", "n_ctx_train", "context_length", "max_model_len"] as const;
const REASONING_PARAMS = new Set(["reasoning", "include_reasoning", "enable_thinking"]);
const REASONING_MODEL_ID_RE = /(?:^|[-_/.:])(?:qwen4|qwq|r1|thinking|reasoner)(?:$|[-_/.:])/iu;

const cleanText = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return !trimmed || hasAsciiControlChars(trimmed) ? undefined : trimmed;
};

function readPositiveContext(obj: JsonObject, keys: readonly string[]): number | undefined {
	for (const key of keys) {
		const candidate = obj[key];
		if (typeof candidate === "number" && Number.isFinite(candidate)) {
			const rounded = Math.round(candidate);
			if (rounded >= 1024 && rounded <= 10_000_000) return rounded;
		}
	}
	return undefined;
}

function extractContextWindow(raw: JsonObject): number | undefined {
	const direct = readPositiveContext(raw, CONTEXT_WINDOW_KEYS);
	if (direct !== undefined) return direct;
	return isObject(raw.meta) ? readPositiveContext(raw.meta, META_CONTEXT_WINDOW_KEYS) : undefined;
}

function hasMmproj(obj: JsonObject): boolean {
	if (obj.mmproj === true) return true;
	if (typeof obj.mmproj !== "string") return false;
	const val = obj.mmproj.trim().toLowerCase();
	return val.length > 0 && val !== "none" && val !== "false" && val !== "null";
}

function detectImageInput(raw: JsonObject): boolean {
	if (Array.isArray(raw.input) && raw.input.includes("image")) return true;
	if (Array.isArray(raw.input_modalities) && raw.input_modalities.includes("image")) return true;
	if (Array.isArray(raw.modalities) && raw.modalities.includes("image")) return true;
	if (isObject(raw.modalities)) {
		if (raw.modalities.vision === true) return true;
		if (Array.isArray(raw.modalities.input) && raw.modalities.input.includes("image")) return true;
	}
	if (isObject(raw.architecture) && typeof raw.architecture.modality === "string") {
		if (raw.architecture.modality.toLowerCase().includes("image")) return true;
	}
	if (Array.isArray(raw.capabilities) && raw.capabilities.some((c) => c === "vision" || c === "multimodal")) {
		return true;
	}
	if (
		isObject(raw.capabilities) &&
		(raw.capabilities.vision === true || raw.capabilities.multimodal === true)
	) {
		return true;
	}
	if (raw.vision === true || raw.multimodal === true || hasMmproj(raw)) return true;
	return (
		isObject(raw.meta) && (raw.meta.vision === true || raw.meta.multimodal === true || hasMmproj(raw.meta))
	);
}

function detectReasoning(id: string, raw: JsonObject): boolean {
	if (raw.reasoning === false) return false;
	if (raw.reasoning === true) return true;
	if (isObject(raw.capabilities)) {
		if (raw.capabilities.reasoning === false || raw.capabilities.thinking === false) return false;
		if (raw.capabilities.reasoning === true || raw.capabilities.thinking === true) return true;
	}
	if (
		Array.isArray(raw.supported_parameters) &&
		raw.supported_parameters.some((p) => typeof p === "string" && REASONING_PARAMS.has(p))
	) {
		return true;
	}
	if (isObject(raw.meta) && (raw.meta.reasoning === true || raw.meta.thinking === true)) return true;
	return REASONING_MODEL_ID_RE.test(id);
}

/** 解析上游 /models 响应（兼容 { data }、{ models } 或顶层数组） */
export function parseUpstreamModels(payload: unknown): SyncedUpstreamModel[] {
	const items = Array.isArray(payload)
		? payload
		: isObject(payload) && Array.isArray(payload.data)
			? payload.data
			: isObject(payload) && Array.isArray(payload.models)
				? payload.models
				: [];
	const seen = new Set<string>();
	const result: SyncedUpstreamModel[] = [];
	for (const item of items) {
		const id = typeof item === "string" ? cleanText(item) : isObject(item) ? cleanText(item.id) : undefined;
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const rec = isObject(item) ? item : {};
		const name = cleanText(rec.display_name) ?? cleanText(rec.name);
		const contextWindow = extractContextWindow(rec);
		result.push({
			id,
			...(name && name !== id ? { name } : {}),
			...(contextWindow ? { contextWindow } : {}),
			...(detectImageInput(rec) ? { imageInput: true } : {}),
			...(detectReasoning(id, rec) ? { reasoning: true } : {}),
		});
		if (result.length >= MAX_SYNCED_MODELS) break;
	}
	return result;
}

/** 合并上游拉取的模型与 models.json 已有模型（保留已有模型的自定义覆写与手动模型） */
export function mergeSyncedModels(existing: unknown, synced: readonly SyncedUpstreamModel[]): JsonObject[] {
	const existingMap = new Map<string, JsonObject>();
	const existingOrder: string[] = [];
	if (Array.isArray(existing)) {
		for (const raw of existing) {
			if (!isObject(raw) || typeof raw.id !== "string" || !raw.id.trim()) continue;
			existingMap.set(raw.id, raw);
			existingOrder.push(raw.id);
		}
	}
	const merged: JsonObject[] = [];
	const seen = new Set<string>();
	for (const m of synced) {
		seen.add(m.id);
		const prev = existingMap.get(m.id);
		const base: JsonObject = prev ? { ...prev } : { id: m.id };
		if (typeof base.name !== "string" && m.name) base.name = m.name;
		if (base.contextWindow === undefined && m.contextWindow) base.contextWindow = m.contextWindow;
		if (base.input === undefined && m.imageInput) base.input = ["text", "image"];
		if (base.reasoning === undefined && m.reasoning) base.reasoning = true;
		merged.push(base);
	}
	for (const id of existingOrder) {
		if (!seen.has(id)) {
			const prev = existingMap.get(id);
			if (prev) merged.push(prev);
		}
	}
	return merged;
}
