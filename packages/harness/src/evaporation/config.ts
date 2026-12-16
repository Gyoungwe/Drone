import { join } from "node:path";
import {
	type ContextManagerMode,
	evapConfigFile,
	evapMode,
	evapModePatch,
	legacyEvap,
	normalizeEvap,
} from "@gyoungwe/drone-contracts";
import { applyCustomEvapOverride } from "../custom-override/runtime.ts";
import { readJsonObjectSync, updateJsonObjectAtomicSync } from "../fs-json.ts";

export { evapConfigFile } from "@gyoungwe/drone-contracts";

function source(dir: string) {
	const primary = readJsonObjectSync(evapConfigFile(dir));
	return primary === undefined ? legacyEvap(readJsonObjectSync(join(dir, "settings.json"))) : (primary ?? {});
}
export function readContextManagerMode(dir: string) {
	return evapMode(source(dir));
}
export function readEvapConfig(dir: string, cwd?: string) {
	return applyCustomEvapOverride(normalizeEvap(source(dir)), dir, cwd);
}
export function writeContextManagerMode(dir: string, mode: ContextManagerMode) {
	updateJsonObjectAtomicSync(evapConfigFile(dir), (data) => Object.assign(data, evapModePatch(mode)));
	if (readContextManagerMode(dir) !== mode) throw new Error("Evaporation mode mismatch");
}
