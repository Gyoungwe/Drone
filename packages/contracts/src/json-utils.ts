/** Strip a leading UTF-8 BOM (U+FEFF) if present. */
export function stripBom(raw: string): string {
	return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

/** Strip single-line/block comments and trailing commas for forgiving JSONC parsing. */
function stripJsonC(raw: string): string {
	return raw
		.replaceAll(/^\s*\/\/.*$/gm, "")
		.replaceAll(/\/\*[\s\S]*?\*\//g, "")
		.replaceAll(/,\s*([}\]])/g, "$1");
}

/** Parse a JSON/JSONC object (stripping any leading BOM); returns null if invalid or not a plain object. */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
	const cleaned = stripBom(raw);
	for (const candidate of [cleaned, stripJsonC(cleaned)]) {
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
