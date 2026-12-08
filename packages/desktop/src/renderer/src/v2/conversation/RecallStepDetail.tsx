import type { useT } from "../../i18n";
import { MetaTag } from "../primitives";
import type { ContextStepMeta } from "./process-context-steps";
import "./recall-step-detail.css";

type T = ReturnType<typeof useT>;
type KnowledgeRecallMeta = Extract<ContextStepMeta, { type: "knowledgeRecall" }>;

const pct = (value?: number) => (value !== undefined ? ` ${Math.round(value * 100)}%` : "");

/** 展开态召回门控与精排细节（复用 MetaTag 展示精排保留的文档标题）。 */
export function RecallStepDetail({ meta, t }: { meta: KnowledgeRecallMeta; t: T }) {
	const { recallGate, recallRerank } = meta;
	const gateItems = recallGate
		? [
				{
					key: "vault",
					label: t("message.v2.contextRecall.gateVault"),
					on: recallGate.needVault,
					conf: recallGate.confidences?.needVault,
				},
				{
					key: "session",
					label: t("message.v2.contextRecall.gateSession"),
					on: recallGate.needSessionRecall,
					conf: recallGate.confidences?.needSessionRecall,
				},
				{
					key: "temporal",
					label: t("message.v2.contextRecall.gateTemporal"),
					on: recallGate.needTemporal,
					conf: recallGate.confidences?.needTemporal,
				},
			]
		: [];
	return (
		<div className="v2-recall-detail" data-testid="v2-recall-step-detail">
			{recallGate && (
				<div className="v2-recall-section">
					<div className="v2-recall-row">
						<span className="v2-step-detail-label">{t("message.v2.contextRecall.gateLabel")}</span>
						{gateItems.map((item) => (
							<span key={item.key} className={`v2-recall-gate-item tabular-nums${item.on ? " is-on" : ""}`}>
								{item.label} ·{" "}
								{t(item.on ? "message.v2.contextRecall.gateOn" : "message.v2.contextRecall.gateOff")}
								{pct(item.conf)}
							</span>
						))}
					</div>
					{recallGate.fallbackReason && (
						<span className="v2-recall-fallback">
							{t("message.v2.contextRecall.gateFallback", { reason: recallGate.fallbackReason })}
						</span>
					)}
				</div>
			)}
			{recallRerank && (
				<div className="v2-recall-section">
					<div className="v2-recall-row tabular-nums">
						<span>
							{t("message.v2.contextRecall.rerankKept", {
								kept: recallRerank.keptCount,
								total: recallRerank.totalCandidates,
							})}
						</span>
						{recallRerank.topScore !== undefined && (
							<span className="v2-step-detail-label">
								{t("message.v2.contextRecall.rerankTopScore", {
									score: recallRerank.topScore.toFixed(2),
								})}
							</span>
						)}
					</div>
					{recallRerank.titles && recallRerank.titles.length > 0 && (
						<div className="v2-recall-row" data-testid="v2-recall-rerank-titles">
							{recallRerank.titles.map((title) => (
								<MetaTag key={title}>{title}</MetaTag>
							))}
						</div>
					)}
					{recallRerank.fallbackReason && (
						<span className="v2-recall-fallback">
							{t("message.v2.contextRecall.rerankFallback", { reason: recallRerank.fallbackReason })}
						</span>
					)}
				</div>
			)}
		</div>
	);
}
