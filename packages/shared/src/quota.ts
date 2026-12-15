export interface SubscriptionQuotaBucket {
	readonly id: string;
	readonly window: "5h" | "weekly" | string;
	readonly label: string;
	/** 已用百分比 0–100（整数），由 remaining_fraction 计算 */
	readonly usedPercent: number;
	/** 剩余百分比 0–100（整数） */
	readonly remainingPercent: number;
	/** ISO-8601 UTC 重置时间（若上游提供） */
	readonly resetAt?: string;
}

export interface SubscriptionQuotaGroup {
	readonly name: string;
	readonly buckets: SubscriptionQuotaBucket[];
}

export interface SubscriptionQuotaProvider {
	readonly providerId: string;
	readonly label: string;
	readonly groups: SubscriptionQuotaGroup[];
	readonly fetchedAt: number;
	readonly stale?: boolean;
	readonly error?: string;
}

export interface SubscriptionQuotaSnapshot {
	readonly providers: SubscriptionQuotaProvider[];
}

export interface GetSubscriptionQuotaOptions {
	readonly force?: boolean;
}
