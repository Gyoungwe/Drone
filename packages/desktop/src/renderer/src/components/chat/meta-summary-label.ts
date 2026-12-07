import type { SummarySegment } from "@drone/shared";
import type { useT } from "../../i18n";
import { displayName } from "./ToolCallCard";

/** 汇总段文案：已知类目走 i18n 模板；other 显示 原名 ×N（无需翻译） */
export function summaryLabel(t: ReturnType<typeof useT>, seg: SummarySegment): string {
	switch (seg.category) {
		case "read":
			return t("message.summaryRead", { n: seg.count });
		case "edit":
			return t("message.summaryEdit", { n: seg.count });
		case "explore":
			return t("message.summaryExplore", { n: seg.count });
		case "search":
			return t("message.summarySearch", { n: seg.count });
		case "fetch":
			return t("message.summaryFetch", { n: seg.count });
		case "bash":
			return t("message.summaryBash", { n: seg.count });
		case "subagent":
			return t("message.summarySubagents", { n: seg.count });
		default:
			return t("message.summaryOther", { name: displayName(seg.name), n: seg.count });
	}
}
