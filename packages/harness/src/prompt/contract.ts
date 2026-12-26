/**
 * Model-facing harness prompt contracts, answer mode, checkpoint rendering,
 * and identity fingerprints (pure, zero SDK/filesystem dependencies).
 */

export const HARNESS_CHECKPOINT_CUSTOM_TYPE = "drone-harness-checkpoint-v1" as const;
export {
	HARNESS_CHECKPOINT_ENTRY,
	HARNESS_CONTRACT_ENTRY,
	HARNESS_UNIT_ENTRY,
} from "@gyoungwe/drone-contracts";
export const ANSWER_MODE_CUSTOM_TYPE = "drone-answer-mode-v1" as const;
export const ANSWER_MODE_DELTA_CUSTOM_TYPE = "drone-answer-mode-delta-v1" as const;

export type AnswerMode = "auto" | "quick" | "academic";
export const ANSWER_MODES: readonly AnswerMode[] = ["auto", "quick", "academic"];

export type HarnessModelFamily = "anthropic" | "gemini" | "gpt" | "codex" | "gpt-astra" | "default";

export type HarnessSourceKind =
	| "task"
	| "todo"
	| "status"
	| "subagent"
	| "compaction"
	| "message"
	| "file"
	| "trace";

export interface HarnessSourceRef {
	kind: HarnessSourceKind;
	id?: string;
	label: string;
	path?: string;
	hash?: string;
	timestamp?: string;
}

export interface HarnessCheckpoint {
	version: 1;
	epoch: number;
	objective: string;
	objectiveSourceId?: string;
	deliverables: string[];
	pendingItems?: string[];
	findings: string[];
	workState: string;
	nextMove: string;
	relevantFiles: string[];
	activeTools?: string[];
	protectedState?: string;
	sources?: HarnessSourceRef[];
}

export interface HarnessContractFingerprint {
	version: 1;
	provider: string;
	model: string;
	system: string;
	tools: string[];
	activeToolCount?: number;
	activeToolsHash?: string;
	activeToolNames?: string[];
	deferredToolCount?: number;
	capabilities: string[];
	skills: string[];
	fingerprint: string;
}

export const HARNESS_CONTRACT = [
	"Research harness contract:",
	"- Inspect relevant files, data, and tool outputs before assuming or choosing a method.",
	"- For specialized scientific databases, literature, protein/gene/drug queries, or knowledge-base lookups, check the turn routing hint and ready MCPs/Skills first (wake via `tool_search` or `codemode`) instead of bypassing them with ad-hoc `bash curl`; when a capability is genuinely missing locally, follow `capability-request` to search and ask user approval.",
	"- Separate observations, interpretations, hypotheses, and unknowns; verify claims, numbers, and outputs against current sources or fresh runs.",
	"- Treat simulated data, teacher outputs, pseudo-labels, and self-generated validators as assumptions, not real-world error checks.",
	"- Preserve source data and existing work: write new results beside existing files rather than silently overwriting, keep partial results on failure, and verify final deliverables under their target conditions.",
	"- Never claim a file was saved, a source was read, a check passed, or a review occurred unless returned by tool evidence; state blockers, failed checks, and limitations plainly.",
	"- Keep progress updates between tools brief (new observation, decision, result, or blocker); format the final answer per the answer mode below (naming changed files and checks run for code/file work).",
	"- Keep private reasoning private; surface only evidence-backed actions, observations, decisions, and conclusions.",
].join("\n");

export const OVERLOOKED_POINTS_RULE =
	'Only if you found something substantive, end with a short section titled "可能被忽略的点" (or "Possibly overlooked" in English) with at most 3 items the user did not ask about: a contradiction between sources, an untested combination, a method from another field, a questionable default assumption, or a next implication of the conclusion. Mark each item as speculative, name its basis (a specific note or paper) and say what experiment or data would test it. Omit the section entirely rather than padding it.';

export const QUICK_ANSWER_CONTRACT = [
	"Answer mode: quick.",
	"- Answer the question directly in a few sentences or a short list; no headings.",
	"- Keep only the caveat that changes how the answer should be used.",
	"- Cite a source (Vault path, DOI or URL) only for a specific fact that depends on it; never invent one.",
].join("\n");

export const ACADEMIC_ANSWER_CONTRACT = [
	"Answer mode: academic. Write the final answer as a scholarly synthesis, in the user's language:",
	"- Verdict-First override for statistical testing: if this turn involves statistical hypothesis testing, differential analysis, significance/FDR testing, or a sub-bot receipt or research ledger with `scientificVerdict` (`no_signal_detected` / `signal_detected` / `not_tested`), output a Verdict-First block at the very top of the reply (within the first 15 lines, before Background and question / Methods and evidence): `> **SCIENTIFIC VERDICT: NO SIGNAL DETECTED / SIGNAL DETECTED / EXPLORATORY**` (use the applicable verdict), plus the independent statistical unit, null/permutation and multiple-testing correction results, and research-ledger recording status; never fabricate mechanisms on a null result.",
	"- Structure the body as Background and question → Methods and evidence → Conclusion, with short headings (after the Verdict-First block when applicable).",
	"- Cite each substantive claim inline as (Author, Year). End with a numbered References list: authors, year, title, venue, DOI; when the reference has a note in the local Vault, add its Vault path.",
	"- Grade every claim explicitly as established (replicated or consensus), supported by evidence (one or a few studies), or speculative (hypothesis or inference); never upgrade weak evidence.",
	"- Use precise terms, units and numbers together with their conditions (organism, sample size, method) instead of vague qualifiers.",
	"- Never invent a reference, DOI, author or number. If a citation could not be checked against a source you actually read, say so next to it.",
	"- Say which parts came from the local knowledge base and which from the web.",
	`- ${OVERLOOKED_POINTS_RULE}`,
].join("\n");

const ACADEMIC_CUES =
	/学术|综述|文献|论文|参考文献|引用|证据|机制|研究进展|机理|假说|研究现状|\bliterature\b|\breview\b|\bevidence\b|\bmechanis(?:m|ms|tic)\b|\bcitations?\b|\breferences?\b|\bstate of the art\b|\bsystematic\b/i;
const QUICK_CUES =
	/简单说|简短|一句话|快速回答|直接告诉|\bbriefly\b|\bin short\b|\bquick(?:ly)?\b|\btl;?dr\b/i;

export function resolveAnswerMode(
	prompt: unknown,
	setting: AnswerMode = "auto",
): Exclude<AnswerMode, "auto"> {
	if (setting === "quick" || setting === "academic") return setting;
	const text = typeof prompt === "string" ? prompt : "";
	if (QUICK_CUES.test(text)) return "quick";
	return ACADEMIC_CUES.test(text) ? "academic" : "quick";
}

export function answerModeContract(mode: Exclude<AnswerMode, "auto">): string {
	return mode === "academic" ? ACADEMIC_ANSWER_CONTRACT : QUICK_ANSWER_CONTRACT;
}

export function resolveHarnessModelFamily(provider: unknown, model: unknown): HarnessModelFamily {
	const value =
		`${typeof provider === "string" ? provider : ""}/${typeof model === "string" ? model : ""}`.toLowerCase();
	if (value.includes("astra") || value.includes("gpt-6")) return "gpt-astra";
	if (value.includes("codex")) return "codex";
	if (value.includes("claude") || value.includes("anthropic")) return "anthropic";
	if (value.includes("gemini") || value.includes("google")) return "gemini";
	if (value.includes("gpt") || value.includes("openai") || value.includes("o1") || value.includes("o3"))
		return "gpt";
	return "default";
}

const FAMILY_GUIDANCE: Record<HarnessModelFamily, string> = {
	anthropic:
		"Be direct and evidence-led. Use short progress updates and put the user-facing synthesis in the final response.",
	gemini:
		"Keep tool observations concrete and separate from conclusions. Organize the final response around the requested result and evidence.",
	gpt: "Work as a pragmatic senior scientist: inspect the project, use tools when evidence is needed, and keep commentary separate from the final answer.",
	codex:
		"Use the host instructions and available tools precisely. Keep commentary as progress and reserve the complete answer for final.",
	"gpt-astra":
		"Pursue independent branches only when they can materially change the result, then integrate their evidence before answering.",
	default:
		"Use the available tools carefully, verify observable results, and shape the final answer to the answer mode.",
};

const ITEM_LIMIT = 1_200;
const ITEM_COUNT_LIMIT = 8;
const CHECKPOINT_LIMIT = 8_000;

function normalize(value: unknown, limit = ITEM_LIMIT): string {
	if (typeof value !== "string") return "";
	const compact = value.replaceAll(/\s+/gu, " ").trim();
	return compact.length > limit ? `${compact.slice(0, Math.max(0, limit - 1))}…` : compact;
}

function xmlEscape(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function list(values: readonly string[]): string[] {
	return values
		.map((value) => normalize(value))
		.filter(Boolean)
		.slice(0, ITEM_COUNT_LIMIT)
		.map((value) => `- ${xmlEscape(value)}`);
}

function section(title: string, values: readonly string[] | string): string {
	const body = Array.isArray(values) ? list(values) : [xmlEscape(normalize(values)) || "(none)"];
	return [`### ${title}`, ...(body.length ? body : ["- (none)"])].join("\n");
}

function sourceLines(sources: readonly HarnessSourceRef[] | undefined): string[] {
	return (sources ?? []).slice(0, ITEM_COUNT_LIMIT).map((source) => {
		const identity = source.id ? ` [${normalize(source.id, 120)}]` : "";
		const path = source.path ? ` (${normalize(source.path, 512)})` : "";
		return `- ${xmlEscape(`${source.kind}${identity}: ${normalize(source.label, 240)}${path}`)}`;
	});
}

export function renderHarnessPromptLayer(
	family: HarnessModelFamily | null,
	skills: readonly string[] = [],
	answerMode?: Exclude<AnswerMode, "auto">,
): string {
	const skillText = skills.length
		? `Loaded skill index:\n${skills
				.slice(0, ITEM_COUNT_LIMIT)
				.map((s) => `- ${s}`)
				.join("\n")}`
		: "";
	return [
		family ? `Model family guidance (${family}): ${FAMILY_GUIDANCE[family]}` : "",
		HARNESS_CONTRACT,
		answerMode ? answerModeContract(answerMode) : "",
		skillText,
	]
		.filter(Boolean)
		.join("\n\n");
}

function renderSections(checkpoint: HarnessCheckpoint, findings: readonly string[]): string {
	return [
		`<drone-context-checkpoint epoch="${Math.max(0, Math.floor(checkpoint.epoch))}">`,
		checkpoint.protectedState ? section("Protected state", checkpoint.protectedState) : "",
		section("Objective", checkpoint.objective),
		checkpoint.pendingItems?.length ? section("Pending items", checkpoint.pendingItems) : "",
		section("Deliverables", checkpoint.deliverables),
		section("Findings", findings),
		section("Work state", checkpoint.workState),
		section("Next move", checkpoint.nextMove),
		section("Relevant files", checkpoint.relevantFiles),
		checkpoint.activeTools?.length ? section("Active tools", checkpoint.activeTools.join(", ")) : "",
		checkpoint.sources?.length ? ["### Sources", ...sourceLines(checkpoint.sources)].join("\n") : "",
		"</drone-context-checkpoint>",
	]
		.filter(Boolean)
		.join("\n\n");
}

export function renderHarnessCheckpoint(checkpoint: HarnessCheckpoint): string {
	let findings = checkpoint.findings.slice(0, ITEM_COUNT_LIMIT);
	let rendered = renderSections(checkpoint, findings);
	while (rendered.length > CHECKPOINT_LIMIT && findings.length > 0) {
		findings = findings.slice(0, -1);
		rendered = renderSections(checkpoint, findings);
	}
	return rendered.length <= CHECKPOINT_LIMIT ? rendered : `${rendered.slice(0, CHECKPOINT_LIMIT - 1)}…`;
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, entry]) => entry !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, entry]) => [key, canonical(entry)]),
	);
}

function identityFingerprint(value: unknown): string {
	const text = JSON.stringify(canonical(value)) ?? "null";
	const mask = 0xffff_ffff_ffff_ffffn;
	const prime = 0x100_0000_01b3n;
	const offset = 0xcbf2_9ce4_8422_2325n;
	return [0n, 1n, 2n, 3n]
		.map((seed) => {
			let hash = (offset ^ (seed * 0x9e37_79b9_7f4a_7c15n)) & mask;
			for (const code of text) {
				hash ^= BigInt(code.codePointAt(0) ?? 0);
				hash = (hash * prime) & mask;
			}
			return hash.toString(16).padStart(16, "0");
		})
		.join("");
}

export function checkpointFingerprint(checkpoint: HarnessCheckpoint): string {
	return identityFingerprint(checkpoint);
}

export function contractFingerprint(input: Omit<HarnessContractFingerprint, "fingerprint">): string {
	return identityFingerprint({
		version: input.version,
		provider: input.provider,
		model: input.model,
		system: input.system,
		tools: [...input.tools].sort(),
		...(input.activeToolsHash ? { activeToolsHash: input.activeToolsHash } : {}),
		capabilities: [...input.capabilities].sort(),
		skills: [...input.skills].sort(),
	});
}
