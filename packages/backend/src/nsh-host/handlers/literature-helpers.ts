import { type LiteratureRecord, NshHostError } from "../types";

const DOI_PREFIX_RE = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/iu;
const DOI_VALUE_RE = /^10\.\d{4,9}\/\S+$/iu;
const MAX_GLOSSARY_TERMS = 32;

export function normalizeDoi(raw: string): string | null {
	const cleaned = raw
		.trim()
		.replace(DOI_PREFIX_RE, "")
		.trim()
		.replace(/[.,;)\]]+$/u, "");
	return DOI_VALUE_RE.test(cleaned) ? cleaned.toLowerCase() : null;
}

export function prioritizeExactDoi(records: readonly LiteratureRecord[], query: string): LiteratureRecord[] {
	const target = normalizeDoi(query);
	if (!target) return [...records];
	const exact: LiteratureRecord[] = [];
	const rest: LiteratureRecord[] = [];
	for (const rec of records) {
		if (normalizeDoi(rec.doi) === target) exact.push(rec);
		else rest.push(rec);
	}
	return exact.length > 0 ? [...exact, ...rest] : [...records];
}

function cleanGlossaryToken(value: string, maxLen: number): string {
	return Array.from(value, (ch) => {
		const code = ch.charCodeAt(0);
		return code < 0x20 || code === 0x7f ? " " : ch;
	})
		.join("")
		.replaceAll(/[\u2028\u2029\s]+/gu, " ")
		.trim()
		.slice(0, maxLen)
		.trim();
}

export function sanitizeCustomTerms(rawOptions: unknown): Array<[string, string]> {
	if (rawOptions === undefined || rawOptions === null) return [];
	if (typeof rawOptions !== "object" || Array.isArray(rawOptions))
		throw new NshHostError("INVALID_ARGS", "Invalid translation options");
	const rawTerms = (rawOptions as { terms?: unknown }).terms;
	if (rawTerms === undefined || rawTerms === null) return [];
	const out: Array<[string, string]> = [];
	if (Array.isArray(rawTerms)) {
		for (const item of rawTerms) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const rec = item as { term?: unknown; translation?: unknown; meaning?: unknown };
			const term = typeof rec.term === "string" ? cleanGlossaryToken(rec.term, 80) : "";
			if (!term) continue;
			const rawTrans =
				typeof rec.translation === "string"
					? rec.translation
					: typeof rec.meaning === "string"
						? rec.meaning
						: "";
			out.push([term, cleanGlossaryToken(rawTrans, 120)]);
			if (out.length >= MAX_GLOSSARY_TERMS) break;
		}
		return out;
	}
	if (typeof rawTerms !== "object") throw new NshHostError("INVALID_ARGS", "Invalid terminology terms");
	for (const [k, v] of Object.entries(rawTerms as Record<string, unknown>)) {
		if (typeof v !== "string") continue;
		const term = cleanGlossaryToken(k, 80);
		if (!term) continue;
		out.push([term, cleanGlossaryToken(v, 120)]);
		if (out.length >= MAX_GLOSSARY_TERMS) break;
	}
	return out;
}
