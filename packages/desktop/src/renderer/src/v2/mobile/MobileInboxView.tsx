import type { BotRunRecord, ItemRecord } from "@drone/shared";
import { useEffect, useMemo } from "react";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { COMPOSER_FOCUS_EVENT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useItemsStore } from "../../stores/items";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { confirmAndCloseItem, jumpToItemResult } from "../blocks/item-navigation";
import { useGroupedItems } from "../blocks/use-grouped-items";
import { navigateToChatView, type SessionNavTarget } from "../session-navigation";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import {
	type ActivityEntry,
	buildMobileActivities,
	MobileActivitySection,
	MobileNeedsYouSection,
	MobileSummaryCard,
} from "./MobileInboxSections";
import { MobilePushBanner } from "./MobilePushBanner";
import { useMobileNavStore } from "./use-mobile-layout";
import "./mobile-inbox.css";

function syncMobileTab(target: SessionNavTarget): void {
	useMobileNavStore.getState().setTab(target === "chat" ? "chat" : "hub");
}

function jumpMobileItem(item: ItemRecord): void {
	void jumpToItemResult(item, { onAfterSwitch: syncMobileTab });
}

function openMobileEntry(entry: ActivityEntry): void {
	if (entry.item) {
		jumpMobileItem(entry.item);
		return;
	}
	if (entry.sessionId) useSessionsStore.getState().switchSession(entry.sessionId);
	navigateToChatView({ onAfterSwitch: syncMobileTab });
}

function useMobileInboxData(t: ReturnType<typeof useT>) {
	const { grouped } = useGroupedItems();
	const answeringId = useItemsStore((s) => s.answeringId);
	const closingId = useItemsStore((s) => s.closingId);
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
		() => buildMobileActivities([...grouped.active, ...grouped.done], recentRuns, t),
		[grouped.active, grouped.done, recentRuns, t],
	);
	return { grouped, runningBotsCount, activities, answeringId, closingId, answerItem };
}

/** 底部第 1 栏「等你定」移动首页：真实接入 items 与 bots 数据，支持触控拍板与一键追赶摘要。 */
export function MobileInboxView() {
	const t = useT();
	const readonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");
	const { grouped, runningBotsCount, activities, answeringId, closingId, answerItem } = useMobileInboxData(t);

	const handleCloseItem = (item: ItemRecord) => {
		if (useMobileLinkPrefs.getState().accessMode === "readonly") return;
		void confirmAndCloseItem(item, t);
	};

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
		navigateToChatView({ onAfterSwitch: syncMobileTab });
		requestAnimationFrame(() => window.dispatchEvent(new Event(COMPOSER_FOCUS_EVENT)));
	};

	return (
		<section className="v2-m-inbox" data-testid="v2-mobile-inbox">
			<MobileSummaryCard
				needsYouCount={grouped.needsYou.length}
				runningBotsCount={runningBotsCount}
				readonly={readonly}
				onCatchUp={handleCatchUp}
			/>
			<MobilePushBanner />
			<MobileNeedsYouSection
				items={grouped.needsYou}
				answeringId={answeringId}
				closingId={closingId}
				readonly={readonly}
				onAnswer={handleAnswer}
				onClose={handleCloseItem}
				onJumpItem={jumpMobileItem}
			/>
			<MobileActivitySection
				activities={activities}
				readonly={readonly}
				closingId={closingId}
				onOpenEntry={openMobileEntry}
				onCloseItem={handleCloseItem}
			/>
		</section>
	);
}
