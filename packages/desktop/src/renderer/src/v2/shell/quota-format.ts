import type {
	SubscriptionQuotaBucket,
	SubscriptionQuotaGroup,
	SubscriptionQuotaProvider,
} from "@drone/shared";
import type { Language } from "../../i18n";

export type QuotaTone = "idle" | "warn" | "err";

export interface ResetCountdown {
	readonly compact: string;
	readonly detail: string;
}

export interface SummaryBuckets {
	readonly groupName: string;
	readonly fiveHour?: SubscriptionQuotaBucket;
	readonly weekly?: SubscriptionQuotaBucket;
	readonly worstUsedPercent: number;
}

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

/** 格式化本地时区 `HH:MM` 时钟字符串 */
export function formatClockTime(timestampMs: number): string {
	const d = new Date(timestampMs);
	if (Number.isNaN(d.getTime())) return "--:--";
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 格式化订阅窗口重置倒计时（借鉴 ccmax-ai.quota-monitor）：
 * - 已过期 / <= 1 分钟：即将刷新 / Soon
 * - < 1h：42m / 42m (20:20)
 * - 同日：3h12m / 3h12m (20:20)
 * - 跨日：2天5h / 2天5h (周六 05:51) 或 2d 5h / 2d 5h (Sat 05:51)
 */
export function formatResetCountdown(
	resetAtIso: string | undefined,
	nowMs: number,
	lang: Language,
): ResetCountdown {
	if (!resetAtIso) return { compact: "", detail: "" };
	const targetMs = Date.parse(resetAtIso);
	if (!Number.isFinite(targetMs)) return { compact: "", detail: "" };
	const diffMs = targetMs - nowMs;
	const soon = lang === "zh" ? "即将刷新" : "Soon";
	if (diffMs <= 60_000) return { compact: soon, detail: soon };

	const totalMinutes = Math.ceil(diffMs / 60_000);
	const days = Math.floor(totalMinutes / 1440);
	const hours = Math.floor((totalMinutes % 1440) / 60);
	const minutes = totalMinutes % 60;
	const now = new Date(nowMs);
	const target = new Date(targetMs);
	const hhmm = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
	const sameDay =
		target.getFullYear() === now.getFullYear() &&
		target.getMonth() === now.getMonth() &&
		target.getDate() === now.getDate();

	if (totalMinutes < 60) {
		const compact = `${totalMinutes}m`;
		return { compact, detail: `${compact} (${hhmm})` };
	}
	if (sameDay) {
		const compact = minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
		return { compact, detail: `${compact} (${hhmm})` };
	}
	const weekday = (lang === "zh" ? WEEKDAYS_ZH : WEEKDAYS_EN)[target.getDay()] ?? "";
	const compact =
		days >= 1
			? lang === "zh"
				? hours > 0
					? `${days}天${hours}h`
					: `${days}天`
				: hours > 0
					? `${days}d ${hours}h`
					: `${days}d`
			: minutes > 0
				? `${hours}h${minutes}m`
				: `${hours}h`;
	return { compact, detail: `${compact} (${weekday} ${hhmm})` };
}

/** 三色阈值：< 50 柔和墨色 idle，50–79 警告 warn，>= 80 危险 err */
export function quotaTone(usedPercent: number): QuotaTone {
	if (usedPercent >= 80) return "err";
	if (usedPercent >= 50) return "warn";
	return "idle";
}

function groupWorstUsed(group: SubscriptionQuotaGroup): number {
	return group.buckets.reduce((max, bucket) => Math.max(max, bucket.usedPercent), 0);
}

function matchesModelGroup(groupName: string, modelId: string): boolean {
	const name = groupName.toLowerCase();
	const model = modelId.toLowerCase();
	if (/(claude|gpt|opus|sonnet|haiku|o1|o3|o4)/u.test(model)) {
		return name.includes("claude") || name.includes("gpt");
	}
	if (model.includes("gemini")) return name.includes("gemini");
	return false;
}

/**
 * 从 Provider 的全部分组中选择用于底边栏紧凑摘要的 5h / 7d 桶：
 * 仅当当前模型归属该 Provider（或未提供 currentProviderId 以兼容旧调用）且命中某分组时优先该组，
 * 否则取最紧（已用 % 最高）的分组。
 */
export function selectSummaryBuckets(
	provider: SubscriptionQuotaProvider,
	currentModelId?: string | null,
	currentProviderId?: string | null,
): SummaryBuckets | null {
	if (provider.groups.length === 0) return null;
	let chosen: SubscriptionQuotaGroup | undefined;
	const providerMatches = currentProviderId == null || currentProviderId === provider.providerId;
	if (currentModelId && providerMatches) {
		chosen = provider.groups.find((group) => matchesModelGroup(group.name, currentModelId));
	}
	if (!chosen) {
		chosen = provider.groups.reduce((best, candidate) =>
			groupWorstUsed(candidate) > groupWorstUsed(best) ? candidate : best,
		);
	}
	const fiveHour = chosen.buckets.find((b) => b.window === "5h" || b.label === "5h");
	const weekly = chosen.buckets.find((b) => b.window === "weekly" || b.label === "7d");
	return {
		groupName: chosen.name,
		...(fiveHour ? { fiveHour } : {}),
		...(weekly ? { weekly } : {}),
		worstUsedPercent: groupWorstUsed(chosen),
	};
}
