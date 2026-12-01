import {
	HANDOFF_CANDIDATE_KINDS,
	HANDOFF_CANDIDATES_MAX,
	type HandoffAdoption,
	type HandoffCandidate,
	type HandoffCandidateKind,
	type HandoffEvidence,
	type HandoffRecord,
} from "@drone/shared";
import { type EvidenceInput, type EvidenceScope, normalizeEvidence } from "./evidence";
import { canonicalJson } from "./signature";

/**
 * 回报里的候选（T676）：文献 bot、知识 bot 只读，想留下的研究笔记、Wiki 修改建议、Zotero 条目只能作为
 * 候选交回。宿主逐条校验（种类、标题、正文、至少一条合格的来源依据），不合格的丢弃并告诉 bot；
 * 用户在主会话里的决定（采纳 / 不采纳）记进交接，整份记录由宿主签名。
 */

/** 模型交来的一条候选（扁平对象；来源依据与回报的依据同一形状）。 */
export interface CandidateInput {
	kind: string;
	title: string;
	body: string;
	target?: string;
	sources?: EvidenceInput[];
}

const oneLine = (value: string) =>
	value.replace(/[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();

const isKind = (kind: string): kind is HandoffCandidateKind =>
	(HANDOFF_CANDIDATE_KINDS as readonly string[]).includes(kind);

/** Wiki 建议的目标只能是 Wiki 里的相对页面名：不能是绝对路径、`~` 开头或含 `..` 段（目标来自模型读过的网页与文献）。 */
const unsafeTarget = (target: string) =>
	/^[/\\~]|^[a-z]:/iu.test(target) || target.split(/[/\\]/u).some((segment) => segment.trim() === "..");

export interface EvaluatedCandidates {
	candidates: HandoffCandidate[];
	/** 被丢弃的候选：序号与原因（回给 bot）。 */
	dropped: string[];
}

async function candidateSources(inputs: EvidenceInput[] | undefined, scope: EvidenceScope) {
	const sources: HandoffEvidence[] = [];
	const errors: string[] = [];
	for (const input of inputs ?? []) {
		const result = await normalizeEvidence(input, scope);
		if ("ok" in result) sources.push(result.ok);
		else errors.push(result.error);
	}
	return { sources, errors };
}

/** 逐条校验候选：标题一行、正文非空、种类合法、至少一条合格的来源依据；不合格的丢弃并记原因。 */
export async function evaluateCandidates(
	inputs: readonly CandidateInput[] | undefined,
	scope: EvidenceScope,
): Promise<EvaluatedCandidates> {
	const candidates: HandoffCandidate[] = [];
	const dropped: string[] = [];
	for (const [index, input] of (inputs ?? []).slice(0, HANDOFF_CANDIDATES_MAX).entries()) {
		const title = oneLine(input.title).slice(0, 200);
		const body = input.body.trim();
		const kind = input.kind;
		// 只有 Wiki 建议带目标；其余种类的 target 不收（研究笔记的落盘位置由宿主给）。
		const target = kind === "wiki-update" && input.target ? oneLine(input.target).slice(0, 400) : "";
		const { sources, errors } = await candidateSources(input.sources, scope);
		const reason = !isKind(kind)
			? `unknown kind ${String(kind)}`
			: !title || !body
				? "empty title or body"
				: unsafeTarget(target)
					? "target must be a relative Wiki page, not an absolute path or one with .."
					: !sources.length
						? `no valid source${errors.length ? ` (${errors.join("; ")})` : ""}`
						: undefined;
		if (reason || !isKind(kind)) dropped.push(`candidate #${index + 1}: ${reason}`);
		else candidates.push({ kind, title, body, ...(target ? { target } : {}), sources });
	}
	return { candidates, dropped };
}

/** 当前回报的候选与它们的决定（只认对得上当前回报提交时间的决定；bot 重交后重新等用户定）。 */
export function candidateStates(
	record: HandoffRecord,
): Array<{ index: number; candidate: HandoffCandidate; decision?: HandoffAdoption["decision"] }> {
	const report = record.report;
	const decisions = (record.adoptions ?? []).filter((entry) => entry.submittedAt === report?.submittedAt);
	return (report?.candidates ?? []).map((candidate, index) => {
		const decision = decisions.find((entry) => entry.index === index)?.decision;
		return { index, candidate, ...(decision ? { decision } : {}) };
	});
}

/** 还没有决定的候选条数（追赶摘要与等你定用）。 */
export function pendingCandidates(record: HandoffRecord | null | undefined): number {
	return record ? candidateStates(record).filter((state) => !state.decision).length : 0;
}

/** 原因码：交接记录的签名核对不过，候选一律不采纳。 */
export const CANDIDATE_UNVERIFIABLE = "handoff-unverifiable";

/**
 * 记下用户对一条候选的决定（在宿主读改写里调用）。签名核对不过、候选不存在、已经定过、
 * 或候选内容与用户确认时看到的不同，都抛错、不改记录。
 */
export function decideCandidate(
	record: HandoffRecord,
	change: { index: number; decision: HandoffAdoption["decision"]; seen?: HandoffCandidate },
): HandoffRecord {
	if (record.signatureValid !== true)
		throw new Error(
			`${CANDIDATE_UNVERIFIABLE}: the handoff record ${record.handoffId} cannot be verified (it may have been changed outside Drone, or signing is unavailable on this computer); none of its candidates can be adopted.`,
		);
	const state = candidateStates(record).find((item) => item.index === change.index);
	const submittedAt = record.report?.submittedAt;
	if (!state || submittedAt === undefined)
		throw new Error(`handoff-candidate-missing: ${record.handoffId} has no candidate #${change.index + 1}`);
	if (state.decision)
		throw new Error(
			`handoff-candidate-decided: candidate #${change.index + 1} was already ${state.decision}`,
		);
	if (change.seen && canonicalJson(change.seen) !== canonicalJson(state.candidate))
		throw new Error(
			`handoff-candidate-changed: candidate #${change.index + 1} changed while the user was asked`,
		);
	const adoption = { index: change.index, decision: change.decision, submittedAt, at: Date.now() };
	const kept = (record.adoptions ?? []).filter((entry) => entry.submittedAt === submittedAt);
	return { ...record, adoptions: [...kept, adoption] };
}
