import { join } from "node:path";
import { channelConfigFile } from "@gyoungwe/drone-contracts";
import { readJsonObjectSync, updateJsonObjectAtomicSync } from "../fs-json.ts";

/**
 * channel-watch 总开关：优先读写 `<agentDir>/drone/channel.json`，
 * 兼容回读旧 `<agentDir>/settings.json` 中的 `channelWatchEnabled`（默认开）。
 */

const CACHE_TTL_MS = 2000;
const MAX_CACHE_ENTRIES = 128;
const cache = new Map<string, { value: boolean; expires: number }>();
const DEFAULT_ENABLED = true;

export { channelConfigFile } from "@gyoungwe/drone-contracts";

function pruneExpiredCache(now: number): void {
	for (const [key, entry] of cache) {
		if (entry.expires <= now) cache.delete(key);
	}
}

/** 读取 channel-watch 开关（带 2s 有界 LRU + TTL 缓存） */
export function readChannelWatchEnabled(agentDir: string): boolean {
	const now = Date.now();
	const cached = cache.get(agentDir);
	if (cached) {
		if (cached.expires > now) {
			cache.delete(agentDir);
			cache.set(agentDir, cached);
			return cached.value;
		}
		cache.delete(agentDir);
	}

	let value = DEFAULT_ENABLED;
	const primary = readJsonObjectSync(channelConfigFile(agentDir));
	if (primary && typeof primary.enabled === "boolean") {
		value = primary.enabled;
	} else if (primary === undefined) {
		const legacy = readJsonObjectSync(join(agentDir, "settings.json"));
		if (legacy?.channelWatchEnabled === false) value = false;
	}
	pruneExpiredCache(now);
	if (cache.has(agentDir)) {
		cache.delete(agentDir);
	} else {
		while (cache.size >= MAX_CACHE_ENTRIES) {
			const oldest = cache.keys().next().value;
			if (oldest === undefined) break;
			cache.delete(oldest);
		}
	}
	cache.set(agentDir, { value, expires: now + CACHE_TTL_MS });
	return value;
}

/** 仅测试用：当前缓存条目数 */
export function getChannelWatchEnabledCacheSize(): number {
	return cache.size;
}

/** 仅测试用：清缓存 */
export function clearChannelWatchEnabledCache(agentDir?: string): void {
	if (agentDir) cache.delete(agentDir);
	else cache.clear();
}

/** 写 enabled 开关到 `<agentDir>/drone/channel.json`（原子写 + 损坏拒写）。 */
export function writeChannelWatchEnabled(agentDir: string, enabled: boolean): void {
	updateJsonObjectAtomicSync(channelConfigFile(agentDir), (existing) => {
		existing.enabled = enabled;
	});
	clearChannelWatchEnabledCache(agentDir);
}
