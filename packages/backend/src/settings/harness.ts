import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	type ContextManagerMode,
	channelConfigFile,
	compactionMaxTriggerTokens,
	compactionMaxTriggerTokensPatch,
	evapConfigFile,
	evapMode,
	evapModePatch,
	legacyEvap,
	normalizeCompactionMaxTriggerTokens,
	parseJsonObject,
} from "@gyoungwe/drone-contracts";
import { JsonStore } from "../json-store";

function config(dir: string, key: "channel" | "evaporation" | "settings") {
	return new JsonStore<Record<string, unknown>>({
		...{
			channel: { path: channelConfigFile(dir), storageId: "agent-channel" },
			evaporation: { path: evapConfigFile(dir), storageId: "agent-evaporation" },
			settings: { path: join(dir, "settings.json"), storageId: "agent-settings" },
		}[key],
		parse: (raw) => {
			const value = parseJsonObject(raw);
			if (!value) throw new SyntaxError("Corrupted settings object");
			return value;
		},
		defaultValue: () => ({}),
	});
}
export function readChannelWatchEnabled(dir: string) {
	const store = config(dir, "channel");
	return existsSync(channelConfigFile(dir))
		? store.readSync().enabled !== false
		: config(dir, "settings").readSync().channelWatchEnabled !== false;
}
export function readContextManagerMode(dir: string): ContextManagerMode {
	const store = config(dir, "evaporation");
	const src = existsSync(evapConfigFile(dir))
		? store.readSync()
		: legacyEvap(config(dir, "settings").readSync());
	return evapMode(src);
}
export function writeContextManagerMode(dir: string, mode: ContextManagerMode) {
	config(dir, "evaporation").updateSync((data) => {
		Object.assign(data, evapModePatch(mode));
	});
	if (readContextManagerMode(dir) !== mode) throw new Error("Evaporation mode mismatch");
}
export function readCompactionMaxTriggerTokens(dir: string): number | null {
	return existsSync(evapConfigFile(dir))
		? compactionMaxTriggerTokens(config(dir, "evaporation").readSync())
		: null;
}
export function writeCompactionMaxTriggerTokens(dir: string, tokens: number | null) {
	const normalized = normalizeCompactionMaxTriggerTokens(tokens);
	if (normalized === undefined) throw new RangeError("Invalid compactionMaxTriggerTokens");
	const hasPrimary = existsSync(evapConfigFile(dir));
	config(dir, "evaporation").updateSync((data) => {
		if (!hasPrimary && Object.keys(data).length === 0) {
			Object.assign(data, legacyEvap(config(dir, "settings").readSync()));
		}
		Object.assign(data, compactionMaxTriggerTokensPatch(normalized));
	});
	if (readCompactionMaxTriggerTokens(dir) !== normalized) {
		throw new Error("Compaction max trigger tokens mismatch");
	}
}
export function writeChannelWatchEnabled(dir: string, enabled: boolean) {
	config(dir, "channel").updateSync((data) => {
		data.enabled = enabled;
	});
}
