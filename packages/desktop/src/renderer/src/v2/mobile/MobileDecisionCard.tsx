import type { ItemRecord } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";

function DecisionReplyRow({
	busy,
	onSubmit,
}: {
	busy: boolean;
	onSubmit: (text: string) => Promise<boolean>;
}) {
	const t = useT();
	const [reply, setReply] = useState("");
	const submit = () => {
		const trimmed = reply.trim();
		if (!trimmed || busy) return;
		void onSubmit(trimmed).then((ok) => {
			if (ok) setReply("");
		});
	};
	return (
		<div className="v2-m-reply-row">
			<input
				type="text"
				className="v2-m-reply-input"
				aria-label={t("mobileV2.inbox.answerPlaceholder")}
				placeholder={t("mobileV2.inbox.answerPlaceholder")}
				value={reply}
				disabled={busy}
				onChange={(e) => setReply(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
						e.preventDefault();
						submit();
					}
				}}
			/>
			<button
				type="button"
				className="v2-m-reply-btn"
				disabled={busy || !reply.trim()}
				data-testid="v2-mobile-reply-submit"
				onClick={submit}
			>
				{t("mobileV2.inbox.answerSend")}
			</button>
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
	const openAsk = item.asks.find((ask) => !ask.answer) ?? item.asks.at(-1);
	return (
		<article className="v2-m-card is-needs-you" data-testid="v2-mobile-needs-you-card" data-item-id={item.id}>
			<div className="v2-m-card-head">
				<span className="v2-m-dot is-warn" aria-hidden="true" />
				<h3 className="v2-m-card-title">{item.title}</h3>
			</div>
			{item.description && <p className="v2-m-card-desc">{item.description}</p>}
			{item.doneMeans && (
				<p className="v2-m-card-meta">
					<span>{t("mobileV2.inbox.doneMeans")}</span>
					{item.doneMeans}
				</p>
			)}
			{openAsk && (
				<div className="v2-m-ask">
					<p className="v2-m-ask-q">{openAsk.question}</p>
					{!readonly && openAsk.options && openAsk.options.length > 0 && (
						<div className="v2-m-options">
							{openAsk.options.map((opt, idx) => {
								const rec = openAsk.recommended === idx;
								return (
									<button
										key={opt}
										type="button"
										disabled={busy}
										className={`v2-m-opt-btn${rec ? " is-recommended" : ""}`}
										data-testid={rec ? "v2-mobile-opt-recommended" : "v2-mobile-opt"}
										onClick={() => void onAnswer(item.id, opt)}
									>
										<span>{opt}</span>
										{rec && <span className="v2-m-rec-pill">{t("mobileV2.inbox.recommended")}</span>}
									</button>
								);
							})}
						</div>
					)}
					{!readonly && <DecisionReplyRow busy={busy} onSubmit={(text) => onAnswer(item.id, text)} />}
				</div>
			)}
		</article>
	);
}
