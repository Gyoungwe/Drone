import { describe, expect, it } from "vitest";
import { en } from "./en";
import { zh } from "./zh";

function flatten(
	obj: Record<string, unknown>,
	prefix = "",
	out = new Map<string, string>(),
): Map<string, string> {
	for (const [key, value] of Object.entries(obj)) {
		const path = prefix ? `${prefix}.${key}` : key;
		if (typeof value === "string") {
			out.set(path, value);
		} else if (value && typeof value === "object") {
			flatten(value as Record<string, unknown>, path, out);
		}
	}
	return out;
}

function extractPlaceholders(template: string): string[] {
	return [
		...new Set([...template.matchAll(/\{(\w+)\}/g)].flatMap((match) => (match[1] ? [match[1]] : []))),
	].sort();
}

describe("i18n dictionary parity", () => {
	const zhEntries = flatten(zh as unknown as Record<string, unknown>);
	const enEntries = flatten(en as unknown as Record<string, unknown>);

	it("keeps zh and en key sets strictly identical", () => {
		const onlyInZh = [...zhEntries.keys()].filter((key) => !enEntries.has(key));
		const onlyInEn = [...enEntries.keys()].filter((key) => !zhEntries.has(key));
		expect(onlyInZh).toEqual([]);
		expect(onlyInEn).toEqual([]);
	});

	it("keeps interpolation placeholders strictly identical between zh and en", () => {
		const mismatches: string[] = [];
		for (const [key, zhValue] of zhEntries) {
			const enValue = enEntries.get(key);
			if (enValue === undefined) continue;
			const zhPlaceholders = extractPlaceholders(zhValue);
			const enPlaceholders = extractPlaceholders(enValue);
			if (zhPlaceholders.join(",") !== enPlaceholders.join(",")) {
				mismatches.push(`${key}: zh={${zhPlaceholders.join(",")}} vs en={${enPlaceholders.join(",")}}`);
			}
		}
		expect(mismatches).toEqual([]);
	});

	it("has no empty string translations in either language", () => {
		const emptyZh = [...zhEntries.entries()].filter(([, value]) => value.length === 0).map(([key]) => key);
		const emptyEn = [...enEntries.entries()].filter(([, value]) => value.length === 0).map(([key]) => key);
		expect(emptyZh).toEqual([]);
		expect(emptyEn).toEqual([]);
	});
});
