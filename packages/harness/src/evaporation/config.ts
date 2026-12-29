import { join } from "node:path";
import {
	type ContextManagerMode,
	compactionMaxTriggerTokens,
	evapConfigFile,
	evapMode,
	evapModePatch,
	type HarnessConfigSnapshot,
	legacyEvap,
	normalizeEvap,
} from "@gyoungwe/drone-contracts";
import { applyCustomEvapFromSnapshot, applyCustomEvapOverride } from "../custom-override/runtime.ts";
import { readJsonObjectSync, updateJsonObjectAtomicSync } from "../fs-json.ts";

export { evapConfigFile } from "@gyoungwe/drone-contracts";

function source(dir: string) {
	const primary = readJsonObjectSync(evapConfigFile(dir));
	return primary === undefined ? legacyEvap(readJsonObjectSync(join(dir, "settings.json"))) : (primary ?? {});
}
export function readContextManagerMode(dir: string) {
	return evapMode(source(dir));
}
export function readCompactionMaxTriggerTokens(dir: string): number | null {
	const primary = readJsonObjectSync(evapConfigFile(dir));
	return primary ? compactionMaxTriggerTokens(primary) : null;
}
export function readEvapConfig(dir: string, cwd?: string, snapshot?: HarnessConfigSnapshot | null) {
	const base = normalizeEvap(source(dir));
	return snapshot ? applyCustomEvapFromSnapshot(base, snapshot) : applyCustomEvapOverride(base, dir, cwd);
}
export function writeContextManagerMode(dir: string, mode: ContextManagerMode) {
	updateJsonObjectAtomicSync(evapConfigFile(dir), (data) => Object.assign(data, evapModePatch(mode)));
	if (readContextManagerMode(dir) !== mode) throw new Error("Evaporation mode mismatch");
}
