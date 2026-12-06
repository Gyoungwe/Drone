import type { ItemRecord } from "@drone/shared";
import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n";
import { triggerDecisionHaptic } from "../../mobile-bridge/native-actions";
import { ClampableText } from "../blocks/ClampableText";
import { MetaTag, V2Button } from "../primitives";

function DecisionReplyRow({
	busy,
	onSubmit,
}: {
	busy: boolean;
	onSubmit: (text: string) => Promise<boolean>;
}) {
	const t = useT();
	const replyId = useId();
	const [reply, setReply] = useState("");
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const submit = () => {
		const trimmed = reply.trim();
		if (!trimmed || busy) return;
		void onSubmit(trimmed).then((ok) => {
			if (ok && mountedRef.current) setReply("");
		});
	};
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
			<V2Button
				variant="secondary"
				size="touch"
				disabled={busy || !reply.trim()}
				data-testid="v2-mobile-reply-submit"
				onClick={submit}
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
	const submittingRef = useRef(false);
	const mountedRef = useRef(true);
	const [localBusy, setLocalBusy] = useState(false);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const effectiveBusy = busy || localBusy;
	const submitAnswer = async (answer: string): Promise<boolean> => {
		const trimmed = answer.trim();
		if (!trimmed || readonly || effectiveBusy || submittingRef.current) return false;
		submittingRef.current = true;
		setLocalBusy(true);
		void triggerDecisionHaptic();
		try {
			return await onAnswer(item.id, trimmed);
		} finally {
			submittingRef.current = false;
			if (mountedRef.current) setLocalBusy(false);
		}
	};

	const openAsk = item.asks.find((ask) => !ask.answer) ?? item.asks.at(-1);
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
										disabled={effectiveBusy}
										className={`v2-m-opt-btn${rec ? " is-recommended" : ""}`}
										data-testid={rec ? "v2-mobile-opt-recommended" : "v2-mobile-opt"}
										onClick={() => void submitAnswer(opt)}
									>
										<span>{opt}</span>
										{rec && <MetaTag>{t("mobileV2.inbox.recommended")}</MetaTag>}
									</V2Button>
								);
							})}
						</div>
					)}
					{!readonly && <DecisionReplyRow busy={effectiveBusy} onSubmit={submitAnswer} />}
				</div>
			)}
		</article>
	);
}
