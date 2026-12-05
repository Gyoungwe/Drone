import { useEffect, useMemo } from "react";
import { useT } from "../../i18n";
import { groupItems, useItemsStore } from "../../stores/items";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { useMobileNavStore } from "./use-mobile-layout";

/**
 * 手机端「对话前首页」紧凑待定入口条：
 * 避免在新建对话首页重复展开完整决策大表单导致底部截断，单屏零溢出直达「等你定」Tab。
 */
export function MobileHomeItemsStrip() {
	const t = useT();
	const items = useItemsStore((s) => s.items);
	const loaded = useItemsStore((s) => s.loaded);
	const readonly = useMobileLinkPrefs((s) => s.accessMode === "readonly");

	useEffect(() => {
		void useItemsStore.getState().load();
		return useItemsStore.getState().subscribe();
	}, []);

	const grouped = useMemo(() => groupItems(items), [items]);

	if (!loaded || items.length === 0) return null;

	const hasNeedsYou = grouped.needsYou.length > 0;
	const primaryList = hasNeedsYou ? grouped.needsYou : grouped.active;
	const first = primaryList[0];
	if (!first) return null;
	const openAsk = first.asks.find((ask) => !ask.answer) ?? first.asks.at(-1);
	const detail = openAsk?.question ?? first.waitingOn ?? first.doneMeans ?? "";
	const preview = detail ? `${first.title} · ${detail}` : first.title;

	const heading = hasNeedsYou
		? t("mobileV2.inbox.homeStripNeedsYou", { count: grouped.needsYou.length })
		: t("mobileV2.inbox.homeStripActive", { count: grouped.active.length });
	const actionLabel =
		hasNeedsYou && !readonly ? t("mobileV2.inbox.homeStripDecide") : t("mobileV2.inbox.homeStripView");

	return (
		<aside
			className={`v2-m-home-strip${hasNeedsYou ? " is-warn" : ""}`}
			data-testid="v2-mobile-home-items-strip"
			aria-label={heading}
		>
			<div className="v2-m-home-strip-main">
				<div className="v2-m-home-strip-head">
					<span className={`v2-m-dot${hasNeedsYou ? " is-warn" : " is-active"}`} aria-hidden="true" />
					<span className="v2-m-home-strip-title">{heading}</span>
				</div>
				<p className="v2-m-home-strip-preview">{preview}</p>
			</div>
			<button
				type="button"
				className="v2-m-home-strip-btn"
				data-testid="v2-mobile-home-items-goto"
				onClick={() => useMobileNavStore.getState().setTab("inbox")}
			>
				{actionLabel}
			</button>
		</aside>
	);
}
