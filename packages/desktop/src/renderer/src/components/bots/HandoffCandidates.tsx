import type { HandoffCandidate, HandoffRecord } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { V2Button } from "../../v2/primitives";
import { BotText } from "./BotText";
import { EvidenceList } from "./HandoffEvidence";

type Decision = "adopted" | "declined" | undefined;

/** 当前回报的候选与用户的决定（只认对得上这份回报提交时间的决定；与宿主同一口径）。 */
export function candidateRows(
	record: HandoffRecord,
): Array<{ candidate: HandoffCandidate; decision: Decision }> {
	const report = record.report;
	const decisions = (record.adoptions ?? []).filter((entry) => entry.submittedAt === report?.submittedAt);
	return (report?.candidates ?? []).map((candidate, index) => ({
		candidate,
		decision: decisions.find((entry) => entry.index === index)?.decision,
	}));
}

/**
 * 「采纳」只是请主会话处理这一条：发一句话给派活的那个会话（只在它开着时），由它调用
 * handoff_candidates，宿主再弹确认窗问你；界面本身不写任何东西，也绝不发到别的会话。
 */
function useAdopt(record: HandoffRecord) {
	const parent = record.parentSessionId;
	const target = useSessionsStore((s) =>
		parent && !isDraftSessionId(parent) && s.sessions.some((session) => session.sessionId === parent)
			? parent
			: null,
	);
	const send = (number: number) =>
		target
			? getPi().prompt(
					target,
					`Adopt candidate #${number} of handoff ${record.handoffId}: use handoff_candidates with decision adopt and follow the main-candidates playbook.`,
				)
			: Promise.reject(new Error("no session"));
	return { target, send };
}

function CandidateItem({
	record,
	candidate,
	decision,
	number,
}: {
	record: HandoffRecord;
	candidate: HandoffCandidate;
	decision: Decision;
	number: number;
}) {
	const t = useT();
	const { target, send } = useAdopt(record);
	const [state, setState] = useState<"idle" | "busy" | "sent">("idle");
	const [error, setError] = useState<string | null>(null);
	// 只有签名明确有效才给采纳（undefined：没有钥匙串或还没核对，宿主也会拒绝）。
	const verified = record.signatureValid === true;
	const adopt = () => {
		setState("busy");
		setError(null);
		send(number)
			.then(() => setState("sent"))
			.catch((failure: unknown) => {
				setState("idle");
				setError(failure instanceof Error ? failure.message : String(failure));
			});
	};
	return (
		<li className="rounded border border-border/60 px-2 py-1" data-testid="handoff-candidate">
			<p className="flex flex-wrap items-center gap-2">
				<span className="rounded-full border border-border px-2 text-[11px] text-ink-dim">
					{t(`handoffs.candidates.kind.${candidate.kind}`)}
				</span>
				<BotText text={candidate.title} className="font-medium text-ink-2" />
				<span className="text-[11px] text-ink-faint">
					{t(`handoffs.candidates.status.${decision ?? "pending"}`)}
				</span>
			</p>
			{candidate.target && (
				<p className="text-[11px] text-ink-faint">
					{t("handoffs.candidates.target")}
					<BotText text={candidate.target} />
				</p>
			)}
			<BotText text={candidate.body} limit={400} className="mt-1 block text-ink-2" />
			<EvidenceList items={candidate.sources} cwd={record.projectDir} />
			{!decision && verified && (
				<div className="mt-1 flex flex-wrap items-center gap-2">
					<V2Button
						size="sm"
						variant="secondary"
						disabled={!target || state === "busy" || state === "sent"}
						onClick={adopt}
					>
						{t("handoffs.candidates.adopt")}
					</V2Button>
					<span className="text-[11px] text-ink-faint">
						{state === "sent"
							? t("handoffs.candidates.adoptSent")
							: t(
									`handoffs.candidates.${target ? "adoptHint" : record.parentSessionId ? "noSession" : "noParent"}`,
								)}
					</span>
					{error && (
						<span className="w-full text-[11px] text-err" role="alert">
							{t("handoffs.candidates.adoptFailed", { detail: error })}
						</span>
					)}
				</div>
			)}
		</li>
	);
}

/** 回报里的候选：只读展示（种类、标题、内容、来源、你的决定）与「采纳」按钮；签名核对不过时不给采纳。 */
export function HandoffCandidates({ record }: { record: HandoffRecord }) {
	const t = useT();
	const rows = candidateRows(record);
	if (!rows.length) return null;
	return (
		<section
			className="mt-2 rounded-lg border border-border/70 p-2"
			aria-label={t("handoffs.candidates.title")}
		>
			<p className="font-semibold text-ink">{t("handoffs.candidates.title")}</p>
			<p className="text-[11px] text-ink-faint">
				{record.signatureValid !== true
					? t("handoffs.candidates.unverifiable")
					: t("handoffs.candidates.note")}
			</p>
			<ol className="mt-1 space-y-1">
				{rows.map(({ candidate, decision }, index) => (
					<CandidateItem
						// biome-ignore lint/suspicious/noArrayIndexKey: 候选按序号定，顺序固定
						key={index}
						record={record}
						candidate={candidate}
						decision={decision}
						number={index + 1}
					/>
				))}
			</ol>
		</section>
	);
}
