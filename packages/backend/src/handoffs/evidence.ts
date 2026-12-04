import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	HANDOFF_EXCERPT_MAX,
	type HandoffDroppedFinding,
	type HandoffEvidence,
	type HandoffFinding,
	type HandoffQuestion,
} from "@drone/shared";
import type { CandidateInput } from "./candidates";

const UNICODE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]/g;

function resolveEvidencePath(rawPath: string, cwd: string, home: string = homedir()): string {
	let p = rawPath.replace(UNICODE_SPACES, " ");
	if (p === "~") p = home;
	else if (p.startsWith("~/")) p = join(home, p.slice(2));
	return isAbsolute(p) ? p : resolve(cwd, p);
}

/** 模型交来的一条依据（扁平对象：按 kind 取各自的定位字段，宿主再收成判别联合）。 */
export interface EvidenceInput {
	kind: string;
	label?: string;
	path?: string;
	line?: number;
	column?: number;
	sheet?: string;
	row?: number;
	ref_kind?: string;
	ref_id?: string;
	revision?: number;
	content_hash?: string;
	tool?: string;
	item?: string;
	outcome?: string;
	id?: string;
	command?: string;
	excerpt?: string;
}

export interface ReportInput {
	verdict: "pass" | "issue" | "blocked";
	summary: string;
	evidence?: EvidenceInput[];
	findings?: Array<{ summary: string; evidence?: EvidenceInput[] }>;
	questions?: Array<{ id?: string; question: string; reason?: string }>;
	/** 候选（T676）：由 candidates.ts 校验，不进本文件的依据评估。 */
	candidates?: CandidateInput[];
}

const LABEL_MAX = 160;
/** 工具结果与记录里最多列出几条被丢弃的意见（计数不受限）。 */
const DROPPED_LISTED = 10;

const text = (value: string | undefined) => value?.trim() || undefined;
const cap = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** 换行、控制符与双向控制符压成空格：label 是一行给人看的短语，不能在界面或提示词里伪造别的行。 */
const oneLine = (value: string | undefined) =>
	text(value?.replace(/[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " "));

/** label：bot 写了就用（压成一行、去空白、限长）；没写按定位字段生成。 */
function labelFor(input: EvidenceInput, fallback: string): string {
	return cap(oneLine(input.label) ?? oneLine(fallback) ?? "evidence", LABEL_MAX);
}

type Normalized = { ok: HandoffEvidence } | { error: string };

/** 文件类依据可以落在哪：这次工作的工作目录，加权限层已授权的根目录（workspaces.json 的项目根）。 */
export interface EvidenceScope {
	cwd: string;
	roots: readonly string[];
}

/** 不存在与不允许用同一句拒绝：handoff_report 不能当成任意路径的存在性探测器。 */
const fileRefused = (raw: string): Normalized => ({
	error: `file not available inside this run's working directory or authorized roots: ${raw}`,
});

export const within = (root: string, path: string) => {
	const rel = relative(root, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** 解析符号链接后落在范围内的文件 → 相对工作目录的路径；否则 undefined（不区分原因）。 */
export async function scopedFile(raw: string, scope: EvidenceScope): Promise<string | undefined> {
	const real = await realpath(resolveEvidencePath(raw, scope.cwd)).catch(() => undefined);
	const cwd = await realpath(scope.cwd).catch(() => undefined);
	if (!real || !cwd) return undefined;
	const roots = await Promise.all(scope.roots.map((root) => realpath(root).catch(() => undefined)));
	if (![cwd, ...roots].some((root) => root !== undefined && within(root, real))) return undefined;
	// 与 deliver_files 同口径：只核对文件存在，不核对行号。
	const info = await stat(real).catch(() => null);
	return info?.isFile() ? relative(cwd, real) : undefined;
}

/** label 里像绝对路径的（/…、~/…、C:\…）不收，回到生成的 label。 */
const ABSOLUTE_IN_LABEL = /(?:^|[\s"'(=:])(?:\/|~[\\/]|[A-Za-z]:[\\/])/;

async function fileEvidence(input: EvidenceInput, scope: EvidenceScope): Promise<Normalized> {
	const raw = text(input.path);
	if (!raw) return { error: "file evidence needs a path" };
	const path = await scopedFile(raw, scope);
	if (!path) return fileRefused(raw);
	const sheet = text(input.sheet);
	const where = [
		sheet,
		input.row ? `row ${input.row}` : input.line ? `line ${input.line}` : undefined,
		input.column ? `col ${input.column}` : undefined,
	].filter(Boolean);
	const fallback = [basename(path), ...where].join(" · ");
	const label = ABSOLUTE_IN_LABEL.test(input.label ?? "") ? undefined : input.label;
	return {
		ok: {
			kind: "file",
			label: labelFor({ ...input, label }, fallback),
			path,
			...(input.line ? { line: input.line } : {}),
			...(input.column ? { column: input.column } : {}),
			...(sheet ? { sheet: cap(sheet, 120) } : {}),
			...(input.row ? { row: input.row } : {}),
		},
	};
}

function outputEvidence(input: EvidenceInput): Normalized {
	const command = text(input.command);
	const excerpt = input.excerpt?.trim() ? input.excerpt : undefined;
	if (!command || !excerpt) return { error: "output evidence needs command and excerpt" };
	const truncated = excerpt.length > HANDOFF_EXCERPT_MAX;
	return {
		ok: {
			kind: "output",
			label: labelFor(input, `$ ${command}`),
			command: cap(command, 1000),
			excerpt: truncated ? excerpt.slice(0, HANDOFF_EXCERPT_MAX) : excerpt,
			truncated,
			sha256: createHash("sha256").update(excerpt).digest("hex"),
		},
	};
}

function referenceEvidence(input: EvidenceInput): Normalized {
	if (input.kind === "receipt") {
		const id = text(input.id);
		return id
			? { ok: { kind: "receipt", label: labelFor(input, `receipt ${id}`), id: cap(id, 200) } }
			: { error: "receipt evidence needs an id" };
	}
	if (input.kind === "check") {
		const [tool, item, outcome] = [text(input.tool), text(input.item), text(input.outcome)];
		if (!tool || !item || !outcome) return { error: "check evidence needs tool, item and outcome" };
		const fallback = `${tool} · ${item}: ${outcome}`;
		const ok = { tool: cap(tool, 120), item: cap(item, 200), outcome: cap(outcome, 200) };
		return { ok: { kind: "check", label: labelFor(input, fallback), ...ok } };
	}
	const [kind, id, hash] = [text(input.ref_kind), text(input.ref_id), text(input.content_hash)];
	if (!kind || !id) return { error: "contract evidence needs ref_kind and ref_id" };
	const ref = {
		kind: cap(kind, 80),
		id: cap(id, 200),
		...(typeof input.revision === "number" ? { revision: input.revision } : {}),
		...(hash ? { contentHash: cap(hash, 128) } : {}),
	};
	const fallback = `${kind} ${id}${ref.revision !== undefined ? ` r${ref.revision}` : ""}`;
	return { ok: { kind: "contract", label: labelFor(input, fallback), ref } };
}

/** 一条依据 → 判别联合；不合格返回原因。 */
export async function normalizeEvidence(input: EvidenceInput, scope: EvidenceScope): Promise<Normalized> {
	if (input.kind === "file") return fileEvidence(input, scope);
	if (input.kind === "output") return outputEvidence(input);
	if (input.kind === "contract" || input.kind === "check" || input.kind === "receipt")
		return referenceEvidence(input);
	return { error: `unknown evidence kind: ${String(input.kind)}` };
}

async function normalizeAll(inputs: readonly EvidenceInput[] | undefined, scope: EvidenceScope) {
	const ok: HandoffEvidence[] = [];
	const errors: string[] = [];
	for (const input of inputs ?? []) {
		const result = await normalizeEvidence(input, scope);
		if ("ok" in result) ok.push(result.ok);
		else errors.push(result.error);
	}
	return { ok, errors };
}

export interface EvaluatedReport {
	/** 整份回报至少有一条合格依据（回报本身的或某条留下的意见的）。 */
	accepted: boolean;
	summary: string;
	evidence: HandoffEvidence[];
	findings: HandoffFinding[];
	questions: HandoffQuestion[];
	droppedFindings: number;
	dropped: HandoffDroppedFinding[];
	/** 回报本身被拒的依据（不计入丢弃意见数）。 */
	rejectedEvidence: string[];
}

/** 逐条校验依据：没有合格依据的意见当场丢弃并计数。 */
export async function evaluateReport(input: ReportInput, scope: EvidenceScope): Promise<EvaluatedReport> {
	const top = await normalizeAll(input.evidence, scope);
	const findings: HandoffFinding[] = [];
	const dropped: HandoffDroppedFinding[] = [];
	let droppedFindings = 0;
	for (const [index, finding] of (input.findings ?? []).entries()) {
		const summary = finding.summary.trim();
		const checked = await normalizeAll(finding.evidence, scope);
		if (summary && checked.ok.length > 0) {
			findings.push({ summary: cap(summary, 2000), evidence: checked.ok });
			continue;
		}
		droppedFindings += 1;
		const reason = !summary
			? "empty finding"
			: checked.errors.length
				? `no valid evidence (${checked.errors.join("; ")})`
				: "no evidence";
		if (dropped.length < DROPPED_LISTED) dropped.push({ index, summary: cap(summary, 200), reason });
	}
	const questions = (input.questions ?? [])
		.filter((question) => question.question.trim())
		.map((question, index) => ({
			id: text(question.id) ?? `q${index + 1}`,
			question: cap(question.question.trim(), 1000),
			reason: cap(question.reason?.trim() ?? "", 1000),
		}));
	return {
		accepted: top.ok.length > 0 || findings.length > 0,
		summary: cap(input.summary.trim(), 4000),
		evidence: top.ok,
		findings,
		questions,
		droppedFindings,
		dropped,
		rejectedEvidence: top.errors,
	};
}
