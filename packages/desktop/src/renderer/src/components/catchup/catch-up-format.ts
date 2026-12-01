import type { CatchUpItem } from "@drone/shared";
import type { MessageKey } from "../../i18n";
import { cleanBotText } from "../bots/BotText";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** 等你定的四类按这个次序列：等你确认的 bot、卡住了带问题的、有疑点的、带候选的；同类新的在前。 */
const WAITING_ORDER: Record<string, number> = {
	"awaiting-confirmation": 0,
	blocked: 1,
	issue: 2,
	candidates: 3,
};

export function orderWaiting(items: readonly CatchUpItem[]): CatchUpItem[] {
	return [...items].sort(
		(a, b) => (WAITING_ORDER[a.kind] ?? 9) - (WAITING_ORDER[b.kind] ?? 9) || b.at - a.at,
	);
}

/** 后端原因码（「码: 英文说明」）→ 人话；不认识的码不显示原文。 */
const REASON_CODES = [
	"bot-not-found",
	"bot-draft",
	"bot-not-dispatchable",
	"bot-main-not-dispatchable",
	"bot-not-numbered",
	"bot-keychain-unavailable",
	"project-missing",
	"project-untrusted",
	"background-off",
	"daily-limit-reached",
	"needs-confirmation",
	"slots-busy",
	"missed-while-off",
	"app-restarted",
	"run-failed",
	"run-timeout",
] as const;

export function reasonText(t: Translate, reason: string | undefined): string {
	const code = /^([a-z-]+):/u.exec(reason ?? "")?.[1];
	const known = REASON_CODES.find((candidate) => candidate === code);
	return t(`catchUp.reason.${known ?? "unknown"}`);
}

/** 来自 bot 或频道的文字只当纯文本：一行、去掉控制与方向字符、截短。 */
export function plain(text: string, max: number): string {
	const clean = cleanBotText(text, true);
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** 「做什么」：定期任务写名字；频道消息写正文（去掉开头点名的 `@bot编号`）。 */
function what(item: CatchUpItem): string {
	if (item.routineName) return plain(item.routineName, 60);
	return plain(item.goal.replace(/^(?:@[A-Za-z0-9_-]+[\s,]*)+/u, ""), 80);
}

/** 一条写成一句话（参数都先清洗，模板里的文字是界面自己的）。 */
export function itemSentence(t: Translate, item: CatchUpItem): string {
	const bot = plain(item.botName, 40);
	const base = { bot, what: what(item) };
	switch (item.kind) {
		case "awaiting-confirmation":
			return t("catchUp.item.awaiting-confirmation", base);
		case "blocked": {
			const question = item.questions?.[0];
			return question
				? t("catchUp.item.blocked", { ...base, question: plain(question, 160) })
				: t("catchUp.item.blockedNoQuestion", base);
		}
		case "issue":
			return t("catchUp.item.issue", base);
		case "candidates":
			return t("catchUp.item.candidates", { ...base, n: item.candidates ?? 1 });
		case "completed":
			return item.verdict
				? t("catchUp.item.completed", { ...base, result: t(`handoffs.verdict.${item.verdict}`) })
				: t("catchUp.item.completedNoVerdict", base);
		case "missed":
			return t("catchUp.item.missed", {
				...base,
				n: item.missedCount ?? 1,
				reason: reasonText(t, item.reason),
			});
		default:
			return t(`catchUp.item.${item.kind}`, { ...base, reason: reasonText(t, item.reason) });
	}
}
