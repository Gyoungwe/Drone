import { open, realpath } from "node:fs/promises";
import { basename, relative, sep } from "node:path";

export type DeliveryDocProfile =
	| "empirical_manuscript"
	| "empirical_report"
	| "prospective_proposal"
	| "literature_survey"
	| "general_doc";

export const DELIVERY_DOC_PROFILES: readonly DeliveryDocProfile[] = [
	"general_doc",
	"literature_survey",
	"prospective_proposal",
	"empirical_report",
	"empirical_manuscript",
];

const ALIAS_RULES: ReadonlyArray<readonly [DeliveryDocProfile, RegExp]> = [
	["empirical_manuscript", /^(?:empirical_manuscript|manuscript|paper)$/],
	["empirical_report", /^(?:empirical_report|report|analysis_report)$/],
	["prospective_proposal", /^(?:prospective_proposal|proposal|grant|study_plan)$/],
	["literature_survey", /^(?:literature_survey|survey|review|literature_review|scoping)$/],
	["general_doc", /^(?:general_doc|general|doc|note|memo)$/],
];

const MAX_HEAD_BYTES = 16 * 1024;
export const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const DATA_OR_SCRIPT_EXT_RE =
	/\.(?:csv|tsv|xlsx|xls|ods|json|jsonl|parquet|h5|h5ad|rds|rdata|fasta|fa|fastq|fq|vcf|bed|bam|gff|gtf|py|r|sh|bash|zsh|pl|jl|sql|ipynb)$/i;
const ANALYSIS_DIR_RE = /(?:^|\/)analysis-results(?:\/|$)/i;
const MANUSCRIPT_DIR_RE = /(?:^|\/)manuscript(?:\/|$)/i;
const MANUSCRIPT_NAME_RE = /(?:^|[^a-z])manuscript(?:[^a-z]|$)/i;
const PROPOSAL_RE =
	/基金|申请书|计划书|开题|研究计划|\bproposal\b|\bgrant\b|\bstudy[ \t]{1,8}plan\b|不含结果|预期结果|拟开展|工作计划/i;
const SURVEY_RE = /调研|综述|盘点|选型|评估报告|\bliterature[ \t]{1,8}review\b|\bsurvey\b|\bscoping\b/i;
const EMPIRICAL_RESULTS_RE =
	/^[ \t]{0,16}(?:#{1,6}[ \t]{0,8}(?:\d+(?:\.\d+)*\.?[ \t]{0,8})?(?:results?|结果|实验结果|分析结果|研究结果)[ \t]{0,16}$|\\section\*?\{[ \t]{0,8}results?[ \t]{0,8}\})/im;
const EMPIRICAL_CAPTION_RE =
	/^[ \t]{0,16}(?:#{1,6}[ \t]{1,8}|\*{1,2}|_{1,2})?(?:Supplementary|Supp\.?|Extended[ \t]{1,8}Data)?[ \t]{0,8}(?:Figure|Fig\.?|Table)[ \t]{0,8}S?\d+[ \t]{0,8}(?:\*{1,2}|_{1,2})?[ \t]{0,8}[:.—–-]/im;
const EMPIRICAL_STAT_RE =
	/(?:\bp\s{0,4}(?:value)?\s{0,4}[<≤=]\s{0,4}0?\.\d+|\bfdr\s{0,4}[<≤=]\s{0,4}0?\.\d+|\bp[._-]?adj\s{0,4}[<≤=]\s{0,4}0?\.\d+|\bn\s{0,4}=\s{0,4}\d+\b)/i;
const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FRONTMATTER_KEY_RE =
	/^[ \t]{0,16}(?:doc_type|doc_profile|docProfile)[ \t]{0,8}:[ \t]{0,8}["']?([A-Za-z0-9_-]+)["']?[ \t]{0,16}$/im;

export async function resolveConfinedRealPath(targetPath: string, realCwd: string | null) {
	if (!realCwd) return null;
	try {
		const realTarget = await realpath(targetPath);
		return realTarget === realCwd || realTarget.startsWith(`${realCwd}${sep}`) ? realTarget : null;
	} catch {
		return null;
	}
}

export async function readHeadConfined(
	filePath: string,
	realCwd: string | null,
	maxBytes = MAX_HEAD_BYTES,
): Promise<string> {
	const realFile = await resolveConfinedRealPath(filePath, realCwd);
	if (!realFile) return "";
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(realFile, "r");
		const info = await handle.stat();
		if (!info.isFile() || info.size === 0) return "";
		const buf = Buffer.alloc(Math.min(info.size, maxBytes));
		const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
		return buf.subarray(0, bytesRead).toString("utf8");
	} catch {
		return "";
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

export function parseFrontmatterDocProfile(text: string): DeliveryDocProfile | undefined {
	const block = FRONTMATTER_RE.exec(text)?.[1];
	const raw = block ? FRONTMATTER_KEY_RE.exec(block)?.[1]?.toLowerCase() : undefined;
	return raw ? ALIAS_RULES.find(([, re]) => re.test(raw))?.[0] : undefined;
}

function strictest(profiles: readonly DeliveryDocProfile[]): DeliveryDocProfile | undefined {
	let best: DeliveryDocProfile | undefined;
	for (const p of profiles) {
		if (!best || DELIVERY_DOC_PROFILES.indexOf(p) > DELIVERY_DOC_PROFILES.indexOf(best)) best = p;
	}
	return best;
}

function normRelPath(filePath: string, cwd: string): string {
	const rel = relative(cwd, filePath).replaceAll("\\", "/");
	return rel && !rel.startsWith("..") ? rel : filePath.replaceAll("\\", "/");
}

function isProfileMap(v: object): v is ReadonlyMap<string, DeliveryDocProfile> {
	return v instanceof Map;
}

export async function resolveDeliveryProfile(input: {
	deliveredPaths: readonly string[];
	manuscriptText: readonly string[];
	hasManuscript: boolean;
	hasFigures: boolean;
	cwd: string;
	realCwd: string | null;
	explicitProfiles?: ReadonlyMap<string, DeliveryDocProfile> | Readonly<Record<string, DeliveryDocProfile>>;
}): Promise<DeliveryDocProfile> {
	const texts = await Promise.all(
		input.manuscriptText.map((p) => readHeadConfined(p, input.realCwd, MAX_SCAN_BYTES)),
	);
	const heads = texts.map((t) => t.slice(0, MAX_HEAD_BYTES));
	const rels = input.deliveredPaths.map((p) => normRelPath(p, input.cwd));
	const hasDataOrScript = input.deliveredPaths.some((p) => DATA_OR_SCRIPT_EXT_RE.test(p));
	const hasEmpiricalContent = texts.some(
		(t) => EMPIRICAL_RESULTS_RE.test(t) || EMPIRICAL_CAPTION_RE.test(t) || EMPIRICAL_STAT_RE.test(t),
	);
	const inAnalysis = rels.some((r) => ANALYSIS_DIR_RE.test(r));
	const isManuscript = rels.some((r) => MANUSCRIPT_DIR_RE.test(r) || MANUSCRIPT_NAME_RE.test(basename(r)));
	const hardEmpirical = hasDataOrScript || hasEmpiricalContent || inAnalysis || isManuscript;
	const inferredEmpirical: DeliveryDocProfile | undefined =
		input.hasFigures || hardEmpirical
			? !input.hasManuscript || (inAnalysis && !isManuscript)
				? "empirical_report"
				: "empirical_manuscript"
			: undefined;

	const map = input.explicitProfiles;
	if (map) {
		const found = isProfileMap(map)
			? input.deliveredPaths.map((p) => map.get(p))
			: input.deliveredPaths.map((p) => (Object.hasOwn(map, p) ? map[p] : undefined));
		const explicit = strictest(found.filter((p): p is DeliveryDocProfile => Boolean(p)));
		if (explicit) {
			if (
				inferredEmpirical &&
				(hardEmpirical || !input.hasManuscript || explicit !== "prospective_proposal")
			) {
				return strictest([explicit, inferredEmpirical]) ?? inferredEmpirical;
			}
			return explicit;
		}
	}

	const fm = strictest(
		heads.map(parseFrontmatterDocProfile).filter((p): p is DeliveryDocProfile => Boolean(p)),
	);
	if (fm) return inferredEmpirical ? (strictest([fm, inferredEmpirical]) ?? inferredEmpirical) : fm;
	if (inferredEmpirical) return inferredEmpirical;

	const signals = input.manuscriptText.map(
		(p, i) => `${basename(p)}\n${(heads[i] ?? "").split(/\r?\n/, 80).join("\n")}`,
	);
	if (signals.some((s) => PROPOSAL_RE.test(s))) return "prospective_proposal";
	if (signals.some((s) => SURVEY_RE.test(s))) return "literature_survey";
	return "general_doc";
}
