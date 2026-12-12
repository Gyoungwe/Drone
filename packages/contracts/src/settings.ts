import { join } from "node:path";

/** Strip single-line/block comments and trailing commas for forgiving JSONC parsing. */
function stripJsonC(raw: string): string {
	return raw
		.replaceAll(/^\s*\/\/.*$/gm, "")
		.replaceAll(/\/\*[\s\S]*?\*\//g, "")
		.replaceAll(/,\s*([}\]])/g, "$1");
}

/** Parse a JSON/JSONC object; returns null if invalid or not a plain object. */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
	for (const candidate of [raw, stripJsonC(raw)]) {
		try {
			const parsed = JSON.parse(candidate) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
			return null;
		} catch {
			// try next candidate
		}
	}
	return null;
}

export function channelConfigFile(dir: string) {
	return join(dir, "drone", "channel.json");
}
export function evapConfigFile(dir: string) {
	return join(dir, "drone", "evaporation.json");
}
