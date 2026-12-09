import { type Static, Type } from "typebox";
import {
	type BotCapabilityPatch,
	BotCapabilityPatchSchema,
	type BotDetail,
	BotDetailSchema,
	type BotDraft,
	BotDraftSchema,
	BotProposalDraftSchema,
	type BotRunPage,
	BotRunPageSchema,
	type BotSummary,
	BotSummarySchema,
} from "./bots-schemas";
import { defineDomain } from "./define";

export {
	BUILTIN_SPECIALIST_BOT_IDS,
	type BuiltinSpecialistBotId,
	computeAutoMatchedSkillsByBot,
	isBuiltinSpecialistBotId,
	matchAutoSpecialistBots,
	type SkillAutoMapInput,
} from "./bot-skill-auto-map";

export {
	BOT_INTERVAL_HOURS,
	BOT_ISSUE_CODES,
	BOT_PROPOSAL_CUSTOM_TYPE,
	BOT_WEEKDAYS,
	type BotApproval,
	BotApprovalSchema,
	type BotCapabilityPatch,
	BotCapabilityPatchSchema,
	type BotDetail,
	BotDetailSchema,
	type BotDraft,
	BotDraftSchema,
	type BotIssue,
	type BotIssueCode,
	BotIssueSchema,
	type BotMemoryAccess,
	BotMemoryAccessSchema,
	type BotMemoryLayer,
	BotMemoryLayerSchema,
	type BotMemoryMode,
	BotMemoryModeSchema,
	type BotPermission,
	BotPermissionSchema,
	type BotProposalDetails,
	BotProposalDetailsSchema,
	type BotProposalDraft,
	BotProposalDraftSchema,
	type BotRunPage,
	BotRunPageSchema,
	type BotRunRecord,
	BotRunRecordSchema,
	BotRunStatusSchema,
	type BotScheduleEntry,
	BotScheduleEntrySchema,
	type BotSource,
	BotSourceSchema,
	type BotState,
	BotStateSchema,
	type BotSummary,
	BotSummarySchema,
	type BotWeekday,
	BotWeekdaySchema,
	DEFAULT_BOT_MEMORY_ACCESS,
} from "./bots-schemas";

const ScopeSchema = Type.Object(
	{ cwd: Type.Optional(Type.String({ minLength: 1 })) },
	{ additionalProperties: false },
);
const TargetSchema = Type.Object(
	{ id: Type.String({ minLength: 1 }), cwd: Type.Optional(Type.String({ minLength: 1 })) },
	{ additionalProperties: false },
);
const ApproveSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		digest: Type.String({ minLength: 64, maxLength: 64 }),
		cwd: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);
const RunQuerySchema = Type.Object(
	{
		botId: Type.String({ minLength: 1 }),
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
	},
	{ additionalProperties: false },
);
const CreateFromProposalSchema = Type.Object(
	{
		draft: BotProposalDraftSchema,
		overwrite: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type CreateBotFromProposalInput = Static<typeof CreateFromProposalSchema>;

const ResetCapabilitiesSchema = Type.Object(
	{
		botId: Type.String({ minLength: 1, maxLength: 64 }),
		cwd: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);
export type ResetBotCapabilitiesInput = Static<typeof ResetCapabilitiesSchema>;

/**
 * Bot Host API：只从渲染端用户操作经 IPC 到达；模型工具与插件能力都不暴露这些方法。
 */
export const BotsContract = defineDomain("bots", {
	methods: {
		list: { args: Type.Tuple([ScopeSchema]), result: Type.Array(BotSummarySchema) },
		get: { args: Type.Tuple([TargetSchema]), result: Type.Union([BotDetailSchema, Type.Null()]) },
		save: { args: Type.Tuple([BotDraftSchema]), result: BotDetailSchema },
		copyBuiltin: { args: Type.Tuple([Type.String({ minLength: 1 })]), result: BotDetailSchema },
		remove: { args: Type.Tuple([Type.String({ minLength: 1 })]), result: Type.Boolean() },
		approve: { args: Type.Tuple([ApproveSchema]), result: BotSummarySchema },
		runs: { args: Type.Tuple([RunQuerySchema]), result: BotRunPageSchema },
		createFromProposal: { args: Type.Tuple([CreateFromProposalSchema]), result: BotDetailSchema },
		updateCapabilities: { args: Type.Tuple([BotCapabilityPatchSchema]), result: BotDetailSchema },
		resetCapabilities: { args: Type.Tuple([ResetCapabilitiesSchema]), result: BotDetailSchema },
	},
});

export type BotScope = Static<typeof ScopeSchema>;
export type BotTarget = Static<typeof TargetSchema>;
export type BotApproveInput = Static<typeof ApproveSchema>;
export type BotRunQuery = Static<typeof RunQuerySchema>;

export interface BotsApi {
	/** 名册：自带 + 用户级（+ 传 cwd 时该项目里带的） */
	listBots(scope: BotScope): Promise<BotSummary[]>;
	getBot(target: BotTarget): Promise<BotDetail | null>;
	/** 新建或修改用户级定义（改名时把按名字存的模型覆盖迁到新名字）；保存即在本进程内视为用户确认。 */
	saveBot(draft: BotDraft): Promise<BotDetail>;
	/** 把自带定义复制成同 id 的用户级定义（覆盖自带；删掉后回到自带）。 */
	copyBuiltinBot(id: string): Promise<BotDetail>;
	/** 删除用户级定义；自带与项目级不可删。 */
	deleteBot(id: string): Promise<boolean>;
	/** 在本进程内确认一份用户级 / 项目级定义的当前内容（digest 须与名册看到的一致；重启后要再确认）。 */
	approveBot(input: BotApproveInput): Promise<BotSummary>;
	/** 按 bot 查运行索引（新到旧分页）。 */
	listBotRuns(query: BotRunQuery): Promise<BotRunPage>;
	/** B4：主框架确认后从 `bot_propose` 草稿创建用户级 bot。 */
	createBotFromProposal(input: CreateBotFromProposalInput): Promise<BotDetail>;
	/** T913：批量增删 Bot 能力授权（内置 Bot 写入轻量用户覆盖，免复制 `.md`；用户级 Bot 直接更新）。 */
	updateBotCapabilities(patch: BotCapabilityPatch): Promise<BotDetail>;
	/** T913：清空指定内置 Bot 的轻量能力覆盖，立即恢复自动领域分配与默认配置。 */
	resetBotCapabilities(input: ResetBotCapabilitiesInput): Promise<BotDetail>;
}
