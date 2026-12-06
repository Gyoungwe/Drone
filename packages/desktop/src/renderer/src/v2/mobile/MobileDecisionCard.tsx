import type { ItemRecord } from "@drone/shared";
import { useId } from "react";
import { useT } from "../../i18n";
import { triggerDecisionHaptic } from "../../mobile-bridge/native-actions";
import { ClampableText } from "../blocks/ClampableText";
import { findOpenAsk } from "../blocks/use-grouped-items";
import { useItemReplyForm } from "../blocks/use-item-reply-form";
import { MetaTag, V2Button } from "../primitives";

function DecisionReplyRow({ form }: { form: ReturnType<typeof useItemReplyForm> }) {
	const t = useT();
	const replyId = useId();
	return (
		<div className="v2-m-reply-row">
			<label className="sr-only" htmlFor={replyId}>
				{t("mobileV2.inbox.answerPlaceholder")}
			</label>
			<input
				id={replyId}
				type="text"
				className="v2-m-reply-input"
				placeholder={t("mobileV2.inbox.answerPlaceholder")}
				value={form.text}
				disabled={form.effectiveBusy}
				onChange={(e) => form.setText(e.target.value)}
				onKeyDown={form.onKeyDown}
			/>
			<V2Button
				variant="secondary"
				size="touch"
				disabled={form.effectiveBusy || !form.text.trim()}
				data-testid="v2-mobile-reply-submit"
				onClick={() => void form.submitText()}
			>
				{t("mobileV2.inbox.answerSend")}
			</V2Button>
		</div>
	);
}

/** 手机端单张「等你定」决策卡：44px+ 触控选项按钮与带输入法守卫的自定义回复栏。 */
export function NeedsYouDecisionCard({
	item,
	busy,
	readonly,
	onAnswer,
}: {
	item: ItemRecord;
	busy: boolean;
	readonly: boolean;
	onAnswer: (itemId: string, answer: string) => Promise<boolean>;
}) {
	const t = useT();
	const form = useItemReplyForm({
		itemId: item.id,
		busy,
		readonly,
		onAnswer,
		onBeforeSubmit: () => void triggerDecisionHaptic(),
	});
	const openAsk = findOpenAsk(item);
	return (
		<article className="v2-m-card is-needs-you" data-testid="v2-mobile-needs-you-card" data-item-id={item.id}>
			<div className="v2-m-card-head">
				<span className="v2-m-dot is-warn" aria-hidden="true" />
				<h3 className="v2-m-card-title">{item.title}</h3>
			</div>
			{item.description && (
				<ClampableText
					text={item.description}
					className="v2-m-card-desc"
					mobile
					testId="v2-mobile-card-desc"
				/>
			)}
			{item.doneMeans && (
				<ClampableText
					text={item.doneMeans}
					prefix={t("mobileV2.inbox.doneMeans")}
					prefixClassName="v2-m-meta-label"
					className="v2-m-card-meta"
					mobile
					testId="v2-mobile-card-done-means"
				/>
			)}
			{openAsk && (
				<div className="v2-m-ask">
					<ClampableText
						text={openAsk.question}
						className="v2-m-ask-q"
						mobile
						testId="v2-mobile-ask-question"
					/>
					{!readonly && openAsk.options && openAsk.options.length > 0 && (
						<div className="v2-m-options">
							{openAsk.options.map((opt, idx) => {
								const rec = openAsk.recommended === idx;
								return (
									<V2Button
										key={opt}
										variant={rec ? "primary" : "secondary"}
										size="touch"
										disabled={form.effectiveBusy}
										className={`v2-m-opt-btn${rec ? " is-recommended" : ""}`}
										data-testid={rec ? "v2-mobile-opt-recommended" : "v2-mobile-opt"}
										onClick={() => void form.submitAnswer(opt)}
									>
										<span>{opt}</span>
										{rec && <MetaTag className="v2-m-rec-pill">{t("home.items.recommended")}</MetaTag>}
									</V2Button>
								);
							})}
						</div>
					)}
					{!readonly && <DecisionReplyRow form={form} />}
				</div>
			)}
		</article>
	);
}
