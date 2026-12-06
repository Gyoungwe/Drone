import type { ItemRecord, WaitRecord } from "@drone/shared";
import { useT } from "../../i18n";
import { V2Button } from "../primitives";
import { ClampableText } from "./ClampableText";
import { formatItemDeadline, getItemJumpLabel, isTerminalItem, jumpToItemResult } from "./item-navigation";
import { findOpenAsk } from "./use-grouped-items";
import { useItemReplyForm } from "./use-item-reply-form";

const STACKED_OPTION_THRESHOLD = 26;

export type CardClose = (item: ItemRecord) => void;
export type AnswerFn = (itemId: string, answer: string) => Promise<boolean>;

interface CardHeadProps {
	item: ItemRecord;
	dotClass: string;
	badge: string;
	badgeWarn?: boolean;
	busy: boolean;
	onClose: CardClose;
}

function ItemCardHead({ item, dotClass, badge, badgeWarn, busy, onClose }: CardHeadProps) {
	const t = useT();
	const jumpLabel = getItemJumpLabel(item, t);
	return (
		<div className="v2-item-head">
			<span className={`v2-item-dot ${dotClass}`} aria-hidden="true" />
			<h4 className="v2-item-title">{item.title}</h4>
			<span className={`v2-item-badge${badgeWarn ? " is-warn" : ""}`}>{badge}</span>
			<div className="v2-item-actions">
				{jumpLabel && (
					<V2Button
						variant="secondary"
						size="xs"
						className="v2-item-action-btn is-jump"
						data-testid="v2-item-jump-result"
						onClick={() => void jumpToItemResult(item)}
					>
						{jumpLabel}
					</V2Button>
				)}
				<V2Button
					variant="ghost"
					size="xs"
					className="v2-item-action-btn is-close"
					data-testid="v2-item-close"
					disabled={busy}
					onClick={() => onClose(item)}
				>
					{isTerminalItem(item) ? t("home.items.removeItem") : t("home.items.closeItem")}
				</V2Button>
			</div>
		</div>
	);
}

function NeedsYouAskForm(p: {
	itemId: string;
	openAsk: ItemRecord["asks"][number];
	busy: boolean;
	onAnswer: AnswerFn;
}) {
	const { itemId, openAsk, busy, onAnswer } = p;
	const t = useT();
	const form = useItemReplyForm({ itemId, busy, onAnswer });
	const stacked = Boolean(openAsk.options?.some((opt) => opt.length > STACKED_OPTION_THRESHOLD));
	return (
		<div className="v2-item-ask">
			<ClampableText text={openAsk.question} className="v2-item-question" testId="v2-item-question" />
			{openAsk.options && openAsk.options.length > 0 && (
				<div className={`v2-item-options${stacked ? " is-stacked" : ""}`}>
					{openAsk.options.map((opt, idx) => {
						const rec = openAsk.recommended === idx;
						return (
							<button
								key={opt}
								type="button"
								disabled={form.effectiveBusy}
								className={`v2-item-opt${rec ? " is-recommended" : ""}`}
								data-testid={rec ? "v2-item-opt-recommended" : "v2-item-opt"}
								onClick={() => void form.submitAnswer(opt)}
							>
								<span className="v2-item-opt-text">{opt}</span>
								{rec && <span className="v2-item-rec-tag">{t("home.items.recommended")}</span>}
							</button>
						);
					})}
				</div>
			)}
			<div className="v2-item-reply">
				<input
					type="text"
					className="v2-item-input"
					aria-label={t("home.items.customPlaceholder")}
					value={form.text}
					disabled={form.effectiveBusy}
					placeholder={t("home.items.customPlaceholder")}
					onChange={(e) => form.setText(e.target.value)}
					onKeyDown={form.onKeyDown}
				/>
				<V2Button
					variant="primary"
					size="xs"
					disabled={form.effectiveBusy || !form.text.trim()}
					onClick={() => void form.submitText()}
					data-testid="v2-item-custom-submit"
				>
					{t("home.items.reply")}
				</V2Button>
			</div>
		</div>
	);
}

export function ItemCard(p: {
	item: ItemRecord;
	waits: readonly WaitRecord[];
	busy: boolean;
	onAnswer: AnswerFn;
	onClose: CardClose;
}) {
	const { item, waits, busy, onAnswer, onClose } = p;
	const t = useT();
	const needsYou = item.status === "needs_you";
	const openAsk = needsYou ? findOpenAsk(item) : undefined;
	const dotClass = needsYou ? "is-warn" : isTerminalItem(item) ? "is-done" : "is-active";
	const badge = needsYou ? t("home.items.needsYouBadge") : t(`home.items.status.${item.status}`);
	return (
		<article
			className={`v2-item-card${needsYou ? " is-needs-you" : ""}`}
			data-testid={needsYou ? "v2-item-needs-you" : "v2-item-row"}
			data-item-id={item.id}
		>
			<ItemCardHead
				item={item}
				dotClass={dotClass}
				badge={badge}
				badgeWarn={needsYou}
				busy={busy}
				onClose={onClose}
			/>
			{needsYou && item.description && (
				<ClampableText text={item.description} className="v2-item-desc" testId="v2-item-desc" />
			)}
			{item.doneMeans && (
				<ClampableText
					text={item.doneMeans}
					prefix={t("home.items.doneMeans")}
					className="v2-item-done-means"
					testId={needsYou ? "v2-item-done-means" : undefined}
				/>
			)}
			{!needsYou && item.waitingOn && (
				<ClampableText
					text={item.waitingOn}
					prefix={t("home.items.waitingOn")}
					className="v2-item-wait-line"
				/>
			)}
			{openAsk && <NeedsYouAskForm itemId={item.id} openAsk={openAsk} busy={busy} onAnswer={onAnswer} />}
			{!needsYou && waits.length > 0 && (
				<ul className="v2-item-waits" data-testid="v2-item-waits">
					{waits.map((wait) => {
						const deadline = formatItemDeadline(wait.deadlineAt);
						return (
							<li key={wait.id} className="v2-item-wait-chip">
								{wait.eventTopic && <span className="v2-item-mono">{wait.eventTopic}</span>}
								{deadline && (
									<span className="v2-item-mono">{t("home.items.deadline", { time: deadline })}</span>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</article>
	);
}
