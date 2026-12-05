import type { BotRunRecord, ItemRecord } from "@drone/shared";
import { useEffect, useMemo } from "react";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { COMPOSER_FOCUS_EVENT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { groupItems, useItemsStore } from "../../stores/items";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { NeedsYouDecisionCard } from "./MobileDecisionCard";
import { useMobileNavStore } from "./use-mobile-layout";
import "./mobile-inbox.css";

interface ActivityEntry {
	id: string;
	title: string;
	subtitle: string;
	badge: string;
	tone: "active" | "done" | "warn";
	sessionId?: string;
}

function buildActivities(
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
		sessionId: item.linkedSessions[0],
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

function SummaryCard({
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
				<button
					type="button"
					className="v2-m-catchup-btn"
					data-testid="v2-mobile-catchup-btn"
					onClick={onCatchUp}
				>
					{t("mobileV2.inbox.catchUpBtn")}
				</button>
			)}
			{readonly && <p className="v2-m-readonly-note">{t("mobileV2.inbox.readonlyNotice")}</p>}
		</div>
	);
}

function ActivitySection({
	activities,
	onOpenSession,
}: {
	activities: readonly ActivityEntry[];
	onOpenSession: (sessionId?: string) => void;
}) {
	const t = useT();
	return (
		<div className="v2-m-section">
			<h2 className="v2-m-section-title">{t("mobileV2.inbox.sectionActivity")}</h2>
			{activities.length === 0 ? (
				<p className="v2-m-empty-hint">{t("mobileV2.inbox.emptyActivity")}</p>
			) : (
				<div className="v2-m-activity-list">
					{activities.map((entry) => (
						<button
							key={entry.id}
							type="button"
							className="v2-m-activity-row"
							onClick={() => onOpenSession(entry.sessionId)}
						>
							<span className={`v2-m-dot is-${entry.tone}`} aria-hidden="true" />
							<span className="v2-m-activity-main">
								<span className="v2-m-activity-title">{entry.title}</span>
								{entry.subtitle && <span className="v2-m-activity-sub">{entry.subtitle}</span>}
							</span>
							<span className="v2-m-activity-badge">{entry.badge}</span>
						</button>
					))}
				</div>
			)}
		</div>
	);
}

function NeedsYouSection({
	items,
	answeringId,
	readonly,
	onAnswer,
}: {
	items: readonly ItemRecord[];
	answeringId: string | null;
	readonly: boolean;
	onAnswer: (itemId: string, answer: string) => Promise<boolean>;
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
					{items.map((item) => (
						<NeedsYouDecisionCard
							key={item.id}
							item={item}
							busy={answeringId === item.id}
							readonly={readonly}
							onAnswer={onAnswer}
						/>
					))}
				</div>
			)}
		</div>
	);
}

function useMobileInboxData(t: ReturnType<typeof useT>) {
	const items = useItemsStore((s) => s.items);
	const answeringId = useItemsStore((s) => s.answeringId);
	const loadItems = useItemsStore((s) => s.load);
	const subscribeItems = useItemsStore((s) => s.subscribe);
	const answerItem = useItemsStore((s) => s.answer);
	const activeDir = useProjectsStore((s) => s.selectedCwd);
	const botRows = useBotsStore((s) => s.rows);
	const botLastRuns = useBotsStore((s) => s.lastRuns);
	const loadBots = useBotsStore((s) => s.load);

	useEffect(() => {
		void loadItems({});
		return subscribeItems();
	}, [loadItems, subscribeItems]);
	useEffect(() => {
		void loadBots(activeDir);
	}, [activeDir, loadBots]);

	const grouped = useMemo(() => groupItems(items), [items]);
	const recentRuns = useMemo(
		() =>
			botRows
				.map((row) => botLastRuns[row.key])
				.filter((run): run is BotRunRecord => Boolean(run))
				.toSorted((a, b) => b.startedAt - a.startedAt),
		[botRows, botLastRuns],
	);
	const runningBotsCount = useMemo(
		() => recentRuns.filter((run) => run.status === "running").length,
		[recentRuns],
	);
	const activities = useMemo(
		() => buildActivities([...grouped.active, ...grouped.done], recentRuns, t),
		[grouped.active, grouped.done, recentRuns, t],
	);
	return { grouped, runningBotsCount, activities, answeringId, answerItem };
}

function openMobileSession(sessionId?: string): void {
	if (sessionId) useSessionsStore.getState().switchSession(sessionId);
	useUiStore.getState().setView("chat");
	useMobileNavStore.getState().setTab("chat");
}

/** 底部第 1 栏「等你定」移动首页：真实接入 items 与 bots 数据，支持触控拍板与一键追赶摘要。 */
export function MobileInboxView() {
	const t = useT();
	const readonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");
	const { grouped, runningBotsCount, activities, answeringId, answerItem } = useMobileInboxData(t);

	const handleAnswer = async (itemId: string, text: string): Promise<boolean> => {
		if (useMobileLinkPrefs.getState().accessMode === "readonly") return false;
		try {
			const updated = await answerItem(itemId, text);
			if (!updated) return false;
			pushToast("info", "mobileV2.inbox.answerSuccess");
			return true;
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			pushToast("error", "mobileV2.inbox.answerFailed", msg);
			return false;
		}
	};

	const handleCatchUp = () => {
		if (useMobileLinkPrefs.getState().accessMode === "readonly") return;
		const draftKey = useSessionsStore.getState().activeSessionId ?? NEW_SESSION_DRAFT_KEY;
		useDraftStore
			.getState()
			.updateDraft(draftKey, (prev) => ({ ...prev, text: t("mobileV2.inbox.catchUpPrompt") }));
		useUiStore.getState().setView("chat");
		useMobileNavStore.getState().setTab("chat");
		requestAnimationFrame(() => window.dispatchEvent(new Event(COMPOSER_FOCUS_EVENT)));
	};

	return (
		<section className="v2-m-inbox" data-testid="v2-mobile-inbox">
			<SummaryCard
				needsYouCount={grouped.needsYou.length}
				runningBotsCount={runningBotsCount}
				readonly={readonly}
				onCatchUp={handleCatchUp}
			/>
			<NeedsYouSection
				items={grouped.needsYou}
				answeringId={answeringId}
				readonly={readonly}
				onAnswer={handleAnswer}
			/>
			<ActivitySection activities={activities} onOpenSession={openMobileSession} />
		</section>
	);
}
