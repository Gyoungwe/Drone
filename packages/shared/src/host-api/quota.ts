import { Type } from "typebox";
import { defineDomain } from "./define";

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

const NonEmptyString = Type.String({ minLength: 1 });
const PercentInt = Type.Integer({ minimum: 0, maximum: 100 });

export const SubscriptionQuotaBucketSchema = Type.Object(
	{
		id: NonEmptyString,
		window: NonEmptyString,
		label: NonEmptyString,
		usedPercent: PercentInt,
		remainingPercent: PercentInt,
		resetAt: Type.Optional(NonEmptyString),
	},
	{ additionalProperties: false },
);

export const SubscriptionQuotaGroupSchema = Type.Object(
	{
		name: NonEmptyString,
		buckets: Type.Array(SubscriptionQuotaBucketSchema),
	},
	{ additionalProperties: false },
);

export const SubscriptionQuotaProviderSchema = Type.Object(
	{
		providerId: NonEmptyString,
		label: NonEmptyString,
		groups: Type.Array(SubscriptionQuotaGroupSchema),
		fetchedAt: Type.Number({ minimum: 0 }),
		stale: Type.Optional(Type.Boolean()),
		error: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

export const SubscriptionQuotaSnapshotSchema = Type.Object(
	{
		providers: Type.Array(SubscriptionQuotaProviderSchema),
	},
	{ additionalProperties: false },
);

export const GetSubscriptionQuotaOptionsSchema = Type.Object(
	{
		force: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

/** 订阅额度与刷新倒计时查询契约（可扩展多 Provider） */
export const QuotaContract = defineDomain("quota", {
	methods: {
		getSubscriptionQuota: {
			args: Type.Union([
				Type.Tuple([]),
				Type.Tuple([Type.Union([GetSubscriptionQuotaOptionsSchema, Type.Undefined()])]),
			]),
			result: SubscriptionQuotaSnapshotSchema,
		},
	},
	events: {},
});

export interface QuotaApi {
	/** 查询已配置订阅提供商（如 Antigravity）的 5h / 7d 订阅额度与刷新倒计时 */
	getSubscriptionQuota(options?: GetSubscriptionQuotaOptions): Promise<SubscriptionQuotaSnapshot>;
}
