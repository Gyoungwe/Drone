import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CustomProviderModelInput, ProviderModelInfo, ProviderModelOverrideInput } from "@drone/shared";

type JsonObject = Record<string, unknown>;

/** 运行时模型里本模块关心的字段（SDK Model 的结构子集） */
export interface RuntimeModelLike {
	id: string;
	name: string;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	input?: readonly string[];
}

const OVERRIDE_FIELDS = ["input", "contextWindow", "maxTokens"] as const;
const CONTEXT_WINDOW_RANGE = { min: 1024, max: 10_000_000 } as const;
const MAX_TOKENS_RANGE = { min: 1, max: 10_000_000 } as const;

const isObject = (value: unknown): value is JsonObject =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);

const hasImage = (input: unknown) => Array.isArray(input) && input.includes("image");

/**
 * 是否算「自定义 / 覆写端点」条目：非内置 id，或内置 id 但声明了 baseUrl / models。
 * 只有 modelOverrides（或 apiKey/headers）的内置条目仍按官方提供商处理，避免编辑器误入自定义模式。
 */
export function customProviderIds(providers: JsonObject, builtinIds: ReadonlySet<string>): Set<string> {
	const isCustom = (id: string, entry: unknown) =>
		!builtinIds.has(id) ||
		(isObject(entry) && (typeof entry.baseUrl === "string" || Array.isArray(entry.models)));
	return new Set(Object.keys(providers).filter((id) => isCustom(id, providers[id])));
}

/** models.json 原文里的自定义模型（id → 原始对象） */
export function customModelMeta(entry: unknown): Map<string, JsonObject> {
	const map = new Map<string, JsonObject>();
	if (!isObject(entry) || !Array.isArray(entry.models)) return map;
	for (const raw of entry.models) {
		if (isObject(raw) && typeof raw.id === "string") map.set(raw.id, raw);
	}
	return map;
}

/** 自定义模型原文 → 编辑表单预填（保留「未设置」状态） */
export function toCustomModelInput(raw: JsonObject): CustomProviderModelInput {
	return {
		id: String(raw.id),
		...(typeof raw.name === "string" ? { name: raw.name } : {}),
		...(raw.reasoning === true ? { reasoning: true } : {}),
		...(typeof raw.contextWindow === "number" ? { contextWindow: raw.contextWindow } : {}),
		...(typeof raw.maxTokens === "number" ? { maxTokens: raw.maxTokens } : {}),
		...(hasImage(raw.input) ? { imageInput: true } : {}),
	};
}

const declaresOverride = (raw: unknown) => isObject(raw) && OVERRIDE_FIELDS.some((field) => field in raw);

/** 运行时模型 → 设置页模型信息：生效值来自运行时（SDK 已叠加 models.json 覆写），另标覆写与本机用量 */
export function describeModel(
	model: RuntimeModelLike,
	entry: unknown,
	usage: ReadonlyMap<string, number>,
	providerId: string,
): ProviderModelInfo {
	const overrides = isObject(entry) && isObject(entry.modelOverrides) ? entry.modelOverrides : {};
	const custom = customModelMeta(entry).get(model.id);
	const usageTokens = usage.get(`${providerId}/${model.id}`) ?? 0;
	return {
		id: model.id,
		name: model.name,
		reasoning: Boolean(model.reasoning),
		...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
		...(typeof model.maxTokens === "number" ? { maxTokens: model.maxTokens } : {}),
		imageInput: hasImage(model.input),
		...(declaresOverride(overrides[model.id]) || declaresOverride(custom) ? { hasOverride: true } : {}),
		...(usageTokens > 0 ? { usageTokens } : {}),
	};
}

function assertRange(label: string, value: number, range: { min: number; max: number }): void {
	if (!Number.isInteger(value) || value < range.min || value > range.max) {
		throw new Error(`${label} 必须是 ${range.min}–${range.max} 之间的整数`);
	}
}

/** 按输入改写一个模型对象（undefined = 不改，null = 删键回默认） */
function patchModelFields(target: JsonObject, input: ProviderModelOverrideInput): void {
	if (input.imageInput === null) delete target.input;
	else if (input.imageInput !== undefined) target.input = input.imageInput ? ["text", "image"] : ["text"];
	for (const [field, range] of [
		["contextWindow", CONTEXT_WINDOW_RANGE],
		["maxTokens", MAX_TOKENS_RANGE],
	] as const) {
		const value = input[field];
		if (value === null) delete target[field];
		else if (value !== undefined) {
			assertRange(field, value, range);
			target[field] = value;
		}
	}
}

/**
 * 把单模型覆写写进 models.json 的 providers 草稿（原地修改）：
 * - 自定义模型（位于 providers[id].models）：直接改模型对象，并清理冗余的 modelOverrides[modelId]；
 * - 其余（内置 / OAuth / 中转）：写 providers[id].modelOverrides[modelId]，空对象逐级清理。
 */
export function applyModelOverride(providers: JsonObject, input: ProviderModelOverrideInput): void {
	const entry: JsonObject = isObject(providers[input.providerId])
		? { ...(providers[input.providerId] as JsonObject) }
		: {};
	const overrides: JsonObject = isObject(entry.modelOverrides) ? { ...entry.modelOverrides } : {};
	const custom = Array.isArray(entry.models)
		? entry.models.find((raw): raw is JsonObject => isObject(raw) && raw.id === input.modelId)
		: undefined;
	if (custom) {
		patchModelFields(custom, input);
		delete overrides[input.modelId];
	} else {
		const next: JsonObject = isObject(overrides[input.modelId])
			? { ...(overrides[input.modelId] as JsonObject) }
			: {};
		patchModelFields(next, input);
		if (Object.keys(next).length > 0) overrides[input.modelId] = next;
		else delete overrides[input.modelId];
	}
	if (Object.keys(overrides).length > 0) entry.modelOverrides = overrides;
	else delete entry.modelOverrides;
	if (Object.keys(entry).length > 0) providers[input.providerId] = entry;
	else delete providers[input.providerId];
}

/** 清空内置 provider 的 baseUrl 回官方时保留的条目（只剩 modelOverrides）；无可保留内容返回 undefined */
export function keepOverridesOnly(entry: unknown): JsonObject | undefined {
	if (!isObject(entry) || !isObject(entry.modelOverrides)) return undefined;
	return Object.keys(entry.modelOverrides).length > 0 ? { modelOverrides: entry.modelOverrides } : undefined;
}

/** 单个会话文件里每个 provider/model 的累计 token */
export function sumSessionUsage(text: string, into: Map<string, number> = new Map()): Map<string, number> {
	for (const line of text.split("\n")) {
		if (!line.includes('"totalTokens"')) continue;
		const parsed = safeParse(line);
		const message = isObject(parsed) && isObject(parsed.message) ? parsed.message : undefined;
		if (message?.role !== "assistant" || !isObject(message.usage)) continue;
		const total = message.usage.totalTokens;
		if (typeof message.provider !== "string" || typeof message.model !== "string") continue;
		if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) continue;
		const key = `${message.provider}/${message.model}`;
		into.set(key, (into.get(key) ?? 0) + total);
	}
	return into;
}

/** 会话 JSONL 行解析（损坏行跳过：会话文件可能正被追加写入，尾行可能不完整） */
function safeParse(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

/** 会话可能在扫描途中被删除：缺失视为不存在，其余 IO 错误照常上抛 */
const ignoreMissing = <T>(promise: Promise<T>): Promise<T | undefined> =>
	promise.catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});

interface FileUsage {
	mtimeMs: number;
	size: number;
	usage: Map<string, number>;
}

export interface UsageScanLimits {
	/** 最多扫描的会话文件数（按修改时间取最新） */
	maxFiles: number;
	/** 单文件字节上限（超出跳过，防巨型会话拖慢设置页） */
	maxFileBytes: number;
}

const DEFAULT_LIMITS: UsageScanLimits = { maxFiles: 400, maxFileBytes: 16 * 1024 * 1024 };

/**
 * 本机会话模型用量索引：按文件 (mtime, size) 缓存单文件汇总，listProviders 重复调用只做 stat，
 * 新增/追加的会话才重读。只读 `<sessionsDir>/<项目>/*.jsonl`，不写共享 sessions/。
 */
export class ModelUsageIndex {
	private readonly files = new Map<string, FileUsage>();

	constructor(
		private readonly sessionsDir: () => string,
		private readonly limits: UsageScanLimits = DEFAULT_LIMITS,
	) {}

	async collect(): Promise<Map<string, number>> {
		const candidates = await this.listSessionFiles();
		const seen = new Set<string>();
		const totals = new Map<string, number>();
		for (const { path, mtimeMs, size } of candidates.slice(0, this.limits.maxFiles)) {
			seen.add(path);
			const usage = await this.fileUsage(path, mtimeMs, size);
			for (const [key, value] of usage) totals.set(key, (totals.get(key) ?? 0) + value);
		}
		for (const path of this.files.keys()) if (!seen.has(path)) this.files.delete(path);
		return totals;
	}

	private async fileUsage(path: string, mtimeMs: number, size: number): Promise<Map<string, number>> {
		const cached = this.files.get(path);
		if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.usage;
		const text = size > this.limits.maxFileBytes ? undefined : await ignoreMissing(readFile(path, "utf8"));
		const usage = text === undefined ? new Map<string, number>() : sumSessionUsage(text);
		this.files.set(path, { mtimeMs, size, usage });
		return usage;
	}

	private async listSessionFiles(): Promise<{ path: string; mtimeMs: number; size: number }[]> {
		const root = this.sessionsDir();
		const projects = (await ignoreMissing(readdir(root, { withFileTypes: true }))) ?? [];
		const files: { path: string; mtimeMs: number; size: number }[] = [];
		for (const project of projects) {
			if (!project.isDirectory()) continue;
			const dir = join(root, project.name);
			for (const name of (await ignoreMissing(readdir(dir))) ?? []) {
				if (!name.endsWith(".jsonl")) continue;
				const info = await ignoreMissing(stat(join(dir, name)));
				if (info) files.push({ path: join(dir, name), mtimeMs: info.mtimeMs, size: info.size });
			}
		}
		return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	}
}
