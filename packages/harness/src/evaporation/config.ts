import { join } from "node:path";
import { evapConfigFile } from "@gyoungwe/drone-contracts";
import { readJsonObjectSync, updateJsonObjectAtomicSync } from "../fs-json.ts";
import { type ContextManagerMode, DEFAULT_EVAP_CONFIG, type EvapConfig } from "./types.ts";

/**
 * 蒸发配置链路：优先读写 `<agentDir>/drone/evaporation.json`，
 * 兼容回读旧 `<agentDir>/settings.json` 中的 `contextEvaporation` 键。
 */

const CACHE_TTL_MS = 2000;
const evapCache = new Map<string, { value: EvapConfig; expires: number }>();
const modeCache = new Map<string, { value: ContextManagerMode; expires: number }>();

export { evapConfigFile } from "@gyoungwe/drone-contracts";

function readEvapSource(agentDir: string): Record<string, unknown> {
	const primary = readJsonObjectSync(evapConfigFile(agentDir));
	if (primary) return primary;
	if (primary === undefined) {
		const legacy = readJsonObjectSync(join(agentDir, "settings.json"));
		if (
			legacy?.contextEvaporation &&
			typeof legacy.contextEvaporation === "object" &&
			!Array.isArray(legacy.contextEvaporation)
		) {
			return legacy.contextEvaporation as Record<string, unknown>;
		}
	}
	return {};
}

function numOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 读取蒸发配置（2s TTL 缓存；缺字段逐项回退默认值）。 */
export function readEvapConfig(agentDir: string): EvapConfig {
	const now = Date.now();
	const cached = evapCache.get(agentDir);
	if (cached && cached.expires > now) return cached.value;

	const src = readEvapSource(agentDir);
	const tiersSrc =
		src.tiers && typeof src.tiers === "object" && !Array.isArray(src.tiers)
			? (src.tiers as Record<string, unknown>)
			: {};
	const tiers = {
		snip: numOr(tiersSrc.snip, DEFAULT_EVAP_CONFIG.tiers.snip),
		prune: numOr(tiersSrc.prune, DEFAULT_EVAP_CONFIG.tiers.prune),
		summarize: numOr(tiersSrc.summarize, DEFAULT_EVAP_CONFIG.tiers.summarize),
	};
	const tier2Scope: "all" | "gt4k" =
		src.tier2Scope === "gt4k" ? "gt4k" : src.tier2Scope === "all" ? "all" : DEFAULT_EVAP_CONFIG.tier2Scope;
	const protectedTools = Array.isArray(src.protectedTools)
		? src.protectedTools.filter((t): t is string => typeof t === "string")
		: DEFAULT_EVAP_CONFIG.protectedTools;
	const value: EvapConfig = {
		tiers,
		budgetTokens: numOr(src.budgetTokens, DEFAULT_EVAP_CONFIG.budgetTokens),
		protectionTokens: numOr(src.protectionTokens, DEFAULT_EVAP_CONFIG.protectionTokens),
		headLines: numOr(src.headLines, DEFAULT_EVAP_CONFIG.headLines),
		tailLines: numOr(src.tailLines, DEFAULT_EVAP_CONFIG.tailLines),
		headTailThreshold: numOr(src.headTailThreshold, DEFAULT_EVAP_CONFIG.headTailThreshold),
		tier2Scope,
		trimAssistantText: src.trimAssistantText === true,
		protectedTools,
	};
	evapCache.set(agentDir, { value, expires: now + CACHE_TTL_MS });
	return value;
}

/** 派生读：`"evaporation" | "off"`（二态，默认蒸发）。 */
export function readContextManagerMode(agentDir: string): ContextManagerMode {
	const now = Date.now();
	const cached = modeCache.get(agentDir);
	if (cached && cached.expires > now) return cached.value;

	const src = readEvapSource(agentDir);
	const mode: ContextManagerMode = src.enabled === false ? "off" : "evaporation";
	modeCache.set(agentDir, { value: mode, expires: now + CACHE_TTL_MS });
	return mode;
}

/**
 * 写模式到 `<agentDir>/drone/evaporation.json`（原子写 + 损坏拒写）。
 * 写后清读缓存，下一轮 context 钩子即见新值。
 */
export function writeContextManagerMode(agentDir: string, mode: ContextManagerMode): void {
	updateJsonObjectAtomicSync(evapConfigFile(agentDir), (existing) => {
		existing.enabled = mode === "evaporation";
	});
	clearEvapConfigCache(agentDir);
}

/** 仅测试用：清缓存 */
export function clearEvapConfigCache(agentDir?: string): void {
	if (agentDir) {
		evapCache.delete(agentDir);
		modeCache.delete(agentDir);
	} else {
		evapCache.clear();
		modeCache.clear();
	}
}
