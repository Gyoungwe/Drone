import type { ProviderModelInfo } from "@drone/shared";

/**
 * 提供商模型胶囊选择的纯逻辑：四档筛选（供应商列表 / 仅所选 / 每系最新 / 仅看用量）、
 * 产品线家族识别、用量与上下文窗口格式化、上下文窗口与批量模型 ID 输入解析。
 */
export type ModelFilter = "all" | "selected" | "latest" | "usage";

export const MODEL_FILTERS: readonly ModelFilter[] = ["all", "selected", "latest", "usage"];

/** 上下文窗口快捷档位 */
export const CONTEXT_PRESETS: readonly number[] = [32_000, 128_000, 200_000, 1_000_000, 2_000_000];

/** 不参与家族/版本判定的修饰词 */
const NOISE_TOKENS = new Set(["latest", "preview", "exp", "experimental", "v"]);
/** 日期后缀：20250514 / 2025-05-14 / 0514（四位月日） */
const DATE_SUFFIX = /[-_@](\d{8}|\d{4}-\d{2}-\d{2}|\d{4})$/;

export interface ModelFamily {
	family: string;
	version: number[];
	/** 日期后缀（同版本时更新者优先） */
	date: number;
}

/**
 * 识别产品线家族与版本号：去掉 `vendor/` 前缀与日期后缀后，字母段拼成家族、数字段组成版本。
 * 例：claude-opus-5-5 → claude-opus [5,5]；claude-3-5-sonnet-20241022 → claude-sonnet [3,5]；
 * gemini-2.5-flash → gemini-flash [2,5]；o4-mini → o-mini [4]；deepseek-v3.2 → deepseek [3,2]。
 */
export function modelFamily(modelId: string): ModelFamily {
	let id = modelId.toLowerCase().split("/").pop() ?? "";
	let date = 0;
	const dated = DATE_SUFFIX.exec(id);
	if (dated) {
		const [, stamp = ""] = dated;
		date = Number(stamp.replaceAll("-", ""));
		id = id.slice(0, dated.index);
	}
	const words: string[] = [];
	const version: number[] = [];
	for (const token of id.split(/[-_.:\s]+|(?<=\d)(?=[a-z])|(?<=[a-z])(?=\d)/)) {
		if (!token || NOISE_TOKENS.has(token)) continue;
		if (/^\d+$/.test(token)) version.push(Number(token));
		else words.push(token);
	}
	return { family: words.join("-") || id, version, date };
}

function compareFamily(a: ModelFamily, b: ModelFamily): number {
	const length = Math.max(a.version.length, b.version.length);
	for (let i = 0; i < length; i++) {
		const diff = (a.version[i] ?? 0) - (b.version[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return a.date - b.date;
}

/** 每个产品线家族只留版本号最新的一枚（同版本取日期新者，再取 id 更短的规范名）；保持原顺序 */
export function filterLatestPerFamily<M extends Pick<ProviderModelInfo, "id">>(models: readonly M[]): M[] {
	const best = new Map<string, { model: M; meta: ModelFamily }>();
	for (const model of models) {
		const meta = modelFamily(model.id);
		const current = best.get(meta.family);
		const order = current ? compareFamily(meta, current.meta) : 1;
		if (!current || order > 0 || (order === 0 && model.id.length < current.model.id.length)) {
			best.set(meta.family, { model, meta });
		}
	}
	const keep = new Set([...best.values()].map((entry) => entry.model));
	return models.filter((model) => keep.has(model));
}

/** 按筛选档位与搜索词过滤；「仅看用量」按用量降序 */
export function filterModels(
	models: readonly ProviderModelInfo[],
	filter: ModelFilter,
	hidden: ReadonlySet<string>,
	query = "",
): ProviderModelInfo[] {
	const needle = query.trim().toLowerCase();
	const matched = needle
		? models.filter((m) => m.id.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle))
		: [...models];
	if (filter === "selected") return matched.filter((m) => !hidden.has(m.id));
	if (filter === "latest") return filterLatestPerFamily(matched);
	if (filter === "usage") {
		return matched
			.filter((m) => (m.usageTokens ?? 0) > 0)
			.sort((a, b) => (b.usageTokens ?? 0) - (a.usageTokens ?? 0));
	}
	return matched;
}

function compact(value: number, unit: number, suffix: string): string {
	const scaled = value / unit;
	const text = scaled >= 100 ? Math.round(scaled).toString() : String(Number(scaled.toFixed(1)));
	return `${text}${suffix}`;
}

/** 用量徽标：1234 → 1.2k，2213244526 → 2.2B */
export function formatTokens(value: number): string {
	if (value >= 1e9) return compact(value, 1e9, "B");
	if (value >= 1e6) return compact(value, 1e6, "M");
	if (value >= 1e3) return compact(value, 1e3, "k");
	return String(Math.round(value));
}

/** 上下文窗口标识：200000 → 200k，1000000 → 1M，1048576 → 1M */
export function formatContextWindow(value: number): string {
	if (value >= 1e6) return compact(value, value % 1_048_576 === 0 ? 1_048_576 : 1e6, "M");
	return compact(value, value % 1024 === 0 && value % 1000 !== 0 ? 1024 : 1000, "k");
}

/** 解析上下文窗口输入：「200k」「1m」「1.5M」「200000」「200,000」；非法或越界返回 null */
export function parseContextWindow(text: string): number | null {
	const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(text.trim().replaceAll(",", "").replaceAll("_", ""));
	if (!match) return null;
	const [, amount = "", suffix = ""] = match;
	const unit = { "": 1, k: 1000, m: 1_000_000 }[suffix.toLowerCase() as "" | "k" | "m"];
	const value = Math.round(Number(amount) * unit);
	return value >= 1024 && value <= 10_000_000 ? value : null;
}

/** 批量粘贴的模型 ID：逗号 / 换行 / 空白分隔，去重并剔除已存在的 */
export function splitModelIds(text: string, existing: Iterable<string> = []): string[] {
	const known = new Set(existing);
	const ids: string[] = [];
	for (const raw of text.split(/[\s,，;；]+/)) {
		const id = raw.trim();
		if (!id || known.has(id)) continue;
		known.add(id);
		ids.push(id);
	}
	return ids;
}
