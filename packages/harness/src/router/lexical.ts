const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_WORD = /[a-z0-9][a-z0-9_-]*/gu;
const CJK_TOKEN = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;

function stemLatin(word: string): string | undefined {
	if (word.endsWith("ies") && word.length > 5) return `${word.slice(0, -3)}y`;
	if (word.endsWith("ing") && word.length > 6) return word.slice(0, -3);
	if (word.endsWith("ed") && word.length > 5) return word.slice(0, -2);
	if (word.endsWith("s") && word.length > 4 && !/(?:ss|us|is)$/u.test(word)) return word.slice(0, -1);
	return undefined;
}

/** Shared router tokenization: Latin words plus CJK unigrams and bigrams. */
export function tokenize(text: string): string[] {
	const lower = text.toLowerCase();
	const tokens: string[] = [];
	for (const match of lower.matchAll(LATIN_WORD)) {
		const word = match[0];
		tokens.push(word);
		const stem = stemLatin(word);
		if (stem) tokens.push(stem);
		if (word.includes("-") || word.includes("_")) {
			for (const part of word.split(/[-_]+/u)) {
				if (part.length >= 2) {
					tokens.push(part);
					const partStem = stemLatin(part);
					if (partStem) tokens.push(partStem);
				}
			}
		}
	}
	for (const sequence of lower.match(CJK_RUN) ?? []) {
		for (let index = 0; index < sequence.length; index += 1) {
			tokens.push(sequence[index] ?? "");
			if (index + 1 < sequence.length) tokens.push(sequence.slice(index, index + 2));
		}
	}
	return tokens.filter(Boolean);
}

function weightedTerms(text: string): Map<string, number> {
	const weights = new Map<string, number>();
	for (const token of new Set(tokenize(text))) weights.set(token, CJK_TOKEN.test(token) ? 0.2 : 1);
	return weights;
}

/** BM25 score normalized against the query's maximum term contribution, in [0, 1]. */
export function bm25Scores(query: string, documents: readonly string[]): number[] {
	const terms = weightedTerms(query);
	if (terms.size === 0 || documents.length === 0) return documents.map(() => 0);
	const docs = documents.map((text) => {
		const counts = new Map<string, number>();
		for (const token of tokenize(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
		return counts;
	});
	const lengths = docs.map((counts) => counts.size);
	const averageLength = lengths.reduce((sum, length) => sum + length, 0) / Math.max(1, lengths.length);
	const k1 = 1.2;
	const b = 0.75;
	const idf = new Map<string, number>();
	for (const term of terms.keys()) {
		const frequency = docs.filter((doc) => doc.has(term)).length;
		idf.set(term, Math.log(1 + (docs.length - frequency + 0.5) / (frequency + 0.5)));
	}
	const maxScore = [...terms].reduce(
		(sum, [term, weight]) => sum + (idf.get(term) ?? 0) * weight * (k1 + 1),
		0,
	);
	return docs.map((doc, index) => {
		let score = 0;
		for (const [term, weight] of terms) {
			const frequency = doc.get(term) ?? 0;
			if (!frequency) continue;
			const norm = frequency + k1 * (1 - b + (b * (lengths[index] ?? 0)) / Math.max(1, averageLength));
			score += (idf.get(term) ?? 0) * weight * ((frequency * (k1 + 1)) / norm);
		}
		return maxScore > 0 ? Math.min(1, score / maxScore) : 0;
	});
}

/** Weighted query-term coverage, independent of the corpus-relative BM25 ranking. */
export function lexicalCoverage(query: string, document: string): number {
	const terms = weightedTerms(query);
	const totalWeight = [...terms.values()].reduce((sum, weight) => sum + weight, 0);
	if (totalWeight === 0) return 0;
	const available = new Set(tokenize(document));
	const matched = [...terms].reduce((sum, [term, weight]) => sum + (available.has(term) ? weight : 0), 0);
	return matched / totalWeight;
}

export const FIGURE_RECIPE_SKILL = "figure-aesthetic-recipe" as const;
export const FIGURE_RECIPE_DOMAINS = ["figures-presentation", "knowledge-base"] as const;

const FIGURE_RECIPE_STRONG_RE =
	/审美配方|配色排版|参考图|绘图配方|出图风格|paper2agent|plotting-recipes|figure-aesthetic-recipe|figure-recipe/iu;
const FIGURE_RECIPE_CHART_RE = /火山图|热图|箱线图|小提琴图|生存曲线|气泡图|桑基图|多面板图|科研绘图/u;

export interface FigureRecipeLexicalMatch {
	readonly matched: boolean;
	readonly domains: readonly (typeof FIGURE_RECIPE_DOMAINS)[number][];
	readonly skill?: typeof FIGURE_RECIPE_SKILL;
}

/** True when the prompt explicitly asks to extract/apply a plotting aesthetic recipe or reference figure style. */
export function isExplicitFigureRecipeCue(text: string): boolean {
	return FIGURE_RECIPE_STRONG_RE.test(text);
}

/** Matches plotting aesthetic recipe and reference-figure cues to plotting + knowledge domains and skill. */
export function matchFigureRecipeLexical(text: string): FigureRecipeLexicalMatch {
	if (FIGURE_RECIPE_STRONG_RE.test(text) || FIGURE_RECIPE_CHART_RE.test(text)) {
		return {
			matched: true,
			domains: FIGURE_RECIPE_DOMAINS,
			skill: FIGURE_RECIPE_SKILL,
		};
	}
	return { matched: false, domains: [] };
}
