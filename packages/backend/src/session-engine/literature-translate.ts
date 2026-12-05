import type {
	LiteratureTargetLanguage,
	LiteratureTranslateInput,
	LiteratureTranslateMode,
	LiteratureTranslateResult,
	LiteratureTranslateTerm,
} from "@drone/shared";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const LITERATURE_TRANSLATE_MAX_CHARS = 4000;
export const LITERATURE_TRANSLATE_TIMEOUT_MS = 30_000;
const MAX_TITLE_CHARS = 240;
const MAX_TERMS = 12;
const MAX_OUTPUT_TOKENS = 1200;

type RuntimeModel = Parameters<ModelRuntime["completeSimple"]>[0];

export interface LiteratureTranslateRuntime {
	getModel: (provider: string, modelId: string) => unknown;
	completeSimple: ModelRuntime["completeSimple"];
	getAvailable?: () => Promise<readonly RuntimeModel[]>;
}

export interface LiteratureTranslateDeps {
	getRuntime: () => Promise<LiteratureTranslateRuntime>;
	getTranslationModelRef: () => Promise<string | null>;
	getSummaryModelRef: () => Promise<string | undefined>;
	getPrimaryModelRef?: () => Promise<string | null>;
	timeoutMs?: number;
}

function lookupModelRef(
	runtime: LiteratureTranslateRuntime,
	ref: string | null | undefined,
): RuntimeModel | null {
	const trimmed = ref?.trim() ?? "";
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return null;
	const found = runtime.getModel(trimmed.slice(0, slash), trimmed.slice(slash + 1));
	return (found as RuntimeModel | undefined) ?? null;
}

function formatModelRef(model: RuntimeModel, fallbackRef?: string): string {
	const record = model as { provider?: unknown; id?: unknown };
	if (typeof record.provider === "string" && typeof record.id === "string") {
		return `${record.provider}/${record.id}`;
	}
	return fallbackRef ?? "unknown";
}

async function resolveTranslationModel(
	runtime: LiteratureTranslateRuntime,
	deps: LiteratureTranslateDeps,
): Promise<{ model: RuntimeModel; modelUsed: string }> {
	const explicitRef = (await deps.getTranslationModelRef())?.trim() ?? "";
	if (explicitRef) {
		const explicit = lookupModelRef(runtime, explicitRef);
		if (!explicit) {
			throw new Error(
				`Translation model ${explicitRef} is not available; pick another in Settings › Model providers or the reader toolbar`,
			);
		}
		return { model: explicit, modelUsed: formatModelRef(explicit, explicitRef) };
	}

	const summaryRef = (await deps.getSummaryModelRef())?.trim() ?? "";
	if (summaryRef) {
		const summary = lookupModelRef(runtime, summaryRef);
		if (summary) return { model: summary, modelUsed: formatModelRef(summary, summaryRef) };
	}

	const primaryRef = (await deps.getPrimaryModelRef?.())?.trim() ?? "";
	if (primaryRef) {
		const primary = lookupModelRef(runtime, primaryRef);
		if (primary) return { model: primary, modelUsed: formatModelRef(primary, primaryRef) };
	}

	const available = await runtime.getAvailable?.();
	const first = available?.[0];
	if (first) return { model: first, modelUsed: formatModelRef(first) };

	throw new Error(
		"No configured model available for literature translation; configure a model provider in Settings › Model providers",
	);
}

function buildSystemPrompt(mode: LiteratureTranslateMode, targetLanguage: LiteratureTargetLanguage): string {
	const lang = targetLanguage === "en" ? "English" : "Simplified Chinese (简体中文)";
	const task =
		mode === "explain"
			? `Provide a rigorous, concise academic explanation in ${lang} unpacking the methodological, statistical, and biological meaning of the selected passage (including study design, variables, statistical logic, and potential caveats).`
			: `Translate the selected scientific passage into fluent, idiomatic academic ${lang}.`;
	return [
		"You are a senior life-sciences and bioinformatics academic editor.",
		task,
		"Rules:",
		"1. Preserve canonical gene/protein symbols (e.g. TOX, PDCD1, TP53), statistical metrics (e.g. BH FDR, log2FC, 95% CI, HR), and bioinformatics/experimental terms (e.g. scRNA-seq, DESeq2, pseudo-bulk) in original English or clear bilingual notation.",
		"2. Output ONLY a JSON object with shape:",
		'{"translation":"<main translation or explanation>","terms":[{"term":"<key domain term>","meaning":"<concise gloss>"}]}',
		"3. Include up to 6 genuinely helpful technical terms in `terms` (empty array if none).",
	].join("\n");
}

function normalizeTerms(raw: unknown): LiteratureTranslateTerm[] {
	if (!Array.isArray(raw)) return [];
	const terms: LiteratureTranslateTerm[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { term?: unknown; meaning?: unknown };
		const term = typeof rec.term === "string" ? rec.term.trim() : "";
		const meaning = typeof rec.meaning === "string" ? rec.meaning.trim() : "";
		if (term && meaning) terms.push({ term, meaning });
		if (terms.length >= MAX_TERMS) break;
	}
	return terms;
}

export function parseTranslationPayload(rawText: string): {
	translation: string;
	terms: LiteratureTranslateTerm[];
} {
	const trimmed = rawText.trim();
	const unfenced = trimmed
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	const candidates = [unfenced];
	const firstBrace = unfenced.indexOf("{");
	const lastBrace = unfenced.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		candidates.push(unfenced.slice(firstBrace, lastBrace + 1));
	}
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const rec = parsed as { translation?: unknown; terms?: unknown };
				const translation = typeof rec.translation === "string" ? rec.translation.trim() : "";
				if (translation) return { translation, terms: normalizeTerms(rec.terms) };
			}
		} catch {
			// try next candidate or fall back to plain text
		}
	}
	return { translation: trimmed, terms: [] };
}

export async function translateLiteratureSelection(
	deps: LiteratureTranslateDeps,
	input: LiteratureTranslateInput,
): Promise<LiteratureTranslateResult> {
	if (input.mode !== "translate" && input.mode !== "explain") {
		throw new Error(`Unsupported literature translation mode: ${String(input.mode)}`);
	}
	const targetLanguage: LiteratureTargetLanguage = input.targetLanguage ?? "zh";
	if (targetLanguage !== "zh" && targetLanguage !== "en") {
		throw new Error(`Unsupported literature target language: ${String(targetLanguage)}`);
	}
	const raw = input.text.trim();
	if (!raw) throw new Error("Selection text is empty");
	const boundedText = raw.slice(0, LITERATURE_TRANSLATE_MAX_CHARS);
	const title = input.title?.trim().slice(0, MAX_TITLE_CHARS);

	const runtime = await deps.getRuntime();
	const { model, modelUsed } = await resolveTranslationModel(runtime, deps);

	const userContent = title ? `Paper title: ${title}\n\nSelected passage:\n${boundedText}` : boundedText;
	const timeoutMs = deps.timeoutMs ?? LITERATURE_TRANSLATE_TIMEOUT_MS;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error(`Translation model request timed out after ${timeoutMs}ms`));
		}, timeoutMs);
	});
	let response: Awaited<ReturnType<LiteratureTranslateRuntime["completeSimple"]>>;
	try {
		response = await Promise.race([
			runtime.completeSimple(
				model,
				{
					systemPrompt: buildSystemPrompt(input.mode, targetLanguage),
					messages: [{ role: "user", content: userContent, timestamp: Date.now() }],
				},
				{ maxTokens: MAX_OUTPUT_TOKENS, maxRetries: 0, signal: controller.signal, timeoutMs },
			),
			deadline,
		]);
	} finally {
		clearTimeout(timer);
	}

	if (controller.signal.aborted) {
		throw new Error(`Translation model request timed out after ${timeoutMs}ms`);
	}
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		throw new Error(
			String(response.errorMessage || `translation model ${response.stopReason}`).slice(0, 300),
		);
	}

	const rawOutput = response.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
		.trim();
	if (!rawOutput) throw new Error("Translation model returned an empty response");

	const parsed = parseTranslationPayload(rawOutput);
	return { ...parsed, modelUsed };
}

export function createLiteratureTranslator(
	deps: LiteratureTranslateDeps,
): (input: LiteratureTranslateInput) => Promise<LiteratureTranslateResult> {
	return (input) => translateLiteratureSelection(deps, input);
}
