import type { BotRunRecord, ItemRecord } from "@drone/shared";
import { useT } from "../../i18n";
import { getItemJumpKind, isTerminalItem } from "../blocks/item-navigation";
import { InlineBanner, StatusChip, V2Button } from "../primitives";
import { NeedsYouDecisionCard } from "./MobileDecisionCard";

export interface ActivityEntry {
	id: string;
	title: string;
	subtitle: string;
	badge: string;
	tone: "active" | "done" | "warn";
	sessionId?: string;
	item?: ItemRecord;
}

export function buildMobileActivities(
	items: readonly ItemRecord[],
	runs: readonly BotRunRecord[],
	t: ReturnType<typeof useT>,
): ActivityEntry[] {
	const itemEntries: ActivityEntry[] = items.slice(0, 6).map((item) => ({
		id: `item:${item.id}`,
		title: item.title,
		subtitle: item.waitingOn ?? item.doneMeans,
		badge: t(`home.items.status.${item.status}`),
		tone: item.status === "done" || item.status === "cancelled" ? "done" : "active",
		sessionId: item.linkedSessions.at(-1),
		item,
	}));
	const botEntries: ActivityEntry[] = runs.slice(0, 4).map((run) => ({
		id: `run:${run.runId}`,
		title: run.botName || run.botId,
		subtitle: run.error || (run.projectDir ? (run.projectDir.split(/[\\/]/).at(-1) ?? run.projectDir) : ""),
		badge:
			run.status === "running"
				? t("mobileV2.inbox.botRunning")
				: run.status === "error" || run.status === "interrupted"
					? t("mobileV2.inbox.botFailed")
					: t("mobileV2.inbox.botDone"),
		tone:
			run.status === "running"
				? "active"
				: run.status === "error" || run.status === "interrupted"
					? "warn"
					: "done",
		sessionId: run.parentSessionId ?? run.childSessionId,
	}));
	return [...itemEntries, ...botEntries];
}

export function MobileSummaryCard({
	needsYouCount,
	runningBotsCount,
	readonly,
	onCatchUp,
}: {
	needsYouCount: number;
	runningBotsCount: number;
	readonly: boolean;
	onCatchUp: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-m-summary-card">
			<div className="v2-m-summary-stats">
				<div className="v2-m-stat">
					<span className="v2-m-stat-val" data-testid="v2-mobile-needs-you-count">
						{needsYouCount}
					</span>
					<span className="v2-m-stat-label">{t("mobileV2.inbox.needsYouCount")}</span>
				</div>
				<div className="v2-m-stat">
					<span className="v2-m-stat-val" data-testid="v2-mobile-running-bots-count">
						{runningBotsCount}
					</span>
					<span className="v2-m-stat-label">{t("mobileV2.inbox.runningBotsCount")}</span>
				</div>
			</div>
			{!readonly && (
				<V2Button
					variant="primary"
					size="touch"
					className="w-full"
					data-testid="v2-mobile-catchup-btn"
					onClick={onCatchUp}
				>
					{t("mobileV2.inbox.catchUpBtn")}
				</V2Button>
			)}
			{readonly && <InlineBanner tone="warn">{t("mobileV2.inbox.readonlyNotice")}</InlineBanner>}
		</div>
	);
}

export function MobileActivitySection({
	activities,
	readonly,
	closingId,
	onOpenEntry,
	onCloseItem,
}: {
	activities: readonly ActivityEntry[];
	readonly: boolean;
	closingId: string | null;
	onOpenEntry: (entry: ActivityEntry) => void;
	onCloseItem: (item: ItemRecord) => void;
}) {
	const t = useT();
	return (
		<div className="v2-m-section">
			<h2 className="v2-m-section-title">{t("mobileV2.inbox.sectionActivity")}</h2>
			{activities.length === 0 ? (
				<p className="v2-m-empty-hint">{t("mobileV2.inbox.emptyActivity")}</p>
			) : (
				<div className="v2-m-activity-list">
					{activities.map((entry) => {
						const chipTone = entry.tone === "done" ? "ok" : entry.tone === "warn" ? "warn" : "working";
						return (
							<div key={entry.id} className="v2-m-activity-item">
								<button type="button" className="v2-m-activity-row" onClick={() => onOpenEntry(entry)}>
									<span className="v2-m-activity-main">
										<span className="v2-m-activity-title">{entry.title}</span>
										{entry.subtitle && <span className="v2-m-activity-sub">{entry.subtitle}</span>}
									</span>
									<StatusChip tone={chipTone}>{entry.badge}</StatusChip>
								</button>
								{entry.item && !readonly && (
									<V2Button
										variant="ghost"
										size="touch"
										data-testid="v2-mobile-item-close"
										disabled={closingId === entry.item.id}
										onClick={() => entry.item && onCloseItem(entry.item)}
									>
										{isTerminalItem(entry.item)
											? t("mobileV2.inbox.removeItem")
											: t("mobileV2.inbox.closeItem")}
									</V2Button>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}

export function MobileNeedsYouSection({
	items,
	answeringId,
	closingId,
	readonly,
	onAnswer,
	onClose,
	onJumpItem,
}: {
	items: readonly ItemRecord[];
	answeringId: string | null;
	closingId: string | null;
	readonly: boolean;
	onAnswer: (itemId: string, answer: string) => Promise<boolean>;
	onClose: (item: ItemRecord) => void;
	onJumpItem: (item: ItemRecord) => void;
}) {
	const t = useT();
	return (
		<div className="v2-m-section">
			<h2 className="v2-m-section-title">{t("mobileV2.inbox.sectionNeedsYou")}</h2>
			{items.length === 0 ? (
				<div className="v2-m-empty" data-testid="v2-mobile-inbox-empty">
					<p className="v2-m-empty-title">{t("mobileV2.inbox.emptyNeedsYouTitle")}</p>
					<p className="v2-m-empty-hint">{t("mobileV2.inbox.emptyNeedsYouHint")}</p>
				</div>
			) : (
				<div className="v2-m-card-list">
					{items.map((item) => {
						const jumpKind = getItemJumpKind(item);
						const jumpLabel =
							jumpKind === "result"
								? t("mobileV2.inbox.jumpResult")
								: jumpKind === "task"
									? t("mobileV2.inbox.jumpTask")
									: jumpKind === "project"
										? t("mobileV2.inbox.jumpProject")
										: null;
						return (
							<div key={item.id} className="v2-m-card-wrap">
								<NeedsYouDecisionCard
									item={item}
									busy={answeringId === item.id || closingId === item.id}
									readonly={readonly}
									onAnswer={onAnswer}
								/>
								{(jumpLabel || !readonly) && (
									<div className="v2-item-actions">
										{jumpLabel && (
											<V2Button
												variant="secondary"
												size="touch"
												data-testid="v2-mobile-item-jump"
												onClick={() => onJumpItem(item)}
											>
												{jumpLabel}
											</V2Button>
										)}
										{!readonly && (
											<V2Button
												variant="ghost"
												size="touch"
												data-testid="v2-mobile-item-close"
												disabled={closingId === item.id}
												onClick={() => onClose(item)}
											>
												{t("mobileV2.inbox.closeItem")}
											</V2Button>
										)}
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
