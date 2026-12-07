import { type Static, Type } from "typebox";
import { defineDomain } from "./define";

/**
 * Bot 名册与定义（B2 后端契约）。bot = 一份定义文件；id 建好后不变，名字可改。
 * 来源：随包自带（builtin，只读）、用户级（user）、项目里带的（project，只在该项目出现）。
 */
export const BotSourceSchema = Type.Union([
	Type.Literal("builtin"),
	Type.Literal("user"),
	Type.Literal("project"),
]);
export type BotSource = Static<typeof BotSourceSchema>;

/** 要点默认记到哪一层（只解析不执行；读写规则归 B5）。 */
export const BotMemoryLayerSchema = Type.Union([Type.Literal("project"), Type.Literal("global")]);
export type BotMemoryLayer = Static<typeof BotMemoryLayerSchema>;

/** 某层记忆对这个 bot 的开放程度：off = 不注入索引、不可读写；read = 注入索引、可读不可写；readwrite = 可读可写。 */
export const BotMemoryModeSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("read"),
	Type.Literal("readwrite"),
]);
export type BotMemoryMode = Static<typeof BotMemoryModeSchema>;
export const BotMemoryAccessSchema = Type.Object(
	{ global: BotMemoryModeSchema, project: BotMemoryModeSchema },
	{ additionalProperties: false },
);
export type BotMemoryAccess = Static<typeof BotMemoryAccessSchema>;
/** 定义文件没写时的记忆开放程度（与升级前行为一致：两层都可读写）。 */
export const DEFAULT_BOT_MEMORY_ACCESS: BotMemoryAccess = { global: "readwrite", project: "readwrite" };

/**
 * 执行权限：ask = 照常逐次确认；full = 这个 bot 的工具确认自动通过，
 * 但不可逆命令、下载后执行等只记本会话的请求（sessionOnly）照样要用户确认。
 */
export const BotPermissionSchema = Type.Union([Type.Literal("ask"), Type.Literal("full")]);
export type BotPermission = Static<typeof BotPermissionSchema>;

export const BOT_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const BOT_INTERVAL_HOURS = [1, 2, 3, 4, 6, 8, 12] as const;
export const BotWeekdaySchema = Type.Union([
	Type.Literal("mon"),
	Type.Literal("tue"),
	Type.Literal("wed"),
	Type.Literal("thu"),
	Type.Literal("fri"),
	Type.Literal("sat"),
	Type.Literal("sun"),
]);
export type BotWeekday = (typeof BOT_WEEKDAYS)[number];

/**
 * 定期任务（T663 起由宿主分派器按 croner 到点触发）。固定选项，不用 cron：
 * daily = 每天 time；weekly = 每周 weekdays 的 time；hourly = 自 time 起每隔 everyHours 小时；
 * monthly = 每月第 monthDay 天的 time（某月没有这一天，比如 2 月 31 日，当月不触发）。
 */
export const BotScheduleEntrySchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 80 }),
		task: Type.String({ minLength: 1, maxLength: 2000 }),
		frequency: Type.Union([
			Type.Literal("daily"),
			Type.Literal("weekly"),
			Type.Literal("hourly"),
			Type.Literal("monthly"),
		]),
		time: Type.String({ pattern: "^(?:[01]\\d|2[0-3]):[0-5]\\d$" }),
		weekdays: Type.Optional(Type.Array(BotWeekdaySchema, { minItems: 1, maxItems: 7 })),
		everyHours: Type.Optional(
			Type.Union([
				Type.Literal(1),
				Type.Literal(2),
				Type.Literal(3),
				Type.Literal(4),
				Type.Literal(6),
				Type.Literal(8),
				Type.Literal(12),
			]),
		),
		/** monthly 的「每月第几天」（1–31）。 */
		monthDay: Type.Optional(Type.Integer({ minimum: 1, maximum: 31 })),
		enabled: Type.Boolean(),
		/** 在哪个项目里做（绝对路径）；不写 = 日常空间（不属于任何项目）。 */
		project: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
		/** 错过的到点醒来后是否补最近一次（缺省不补，只记「错过了几次」）。 */
		catchUp: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type BotScheduleEntry = Static<typeof BotScheduleEntrySchema>;

/**
 * 确认状态：自带（随包且摘要与主进程清单相符）天然已确认；用户级 / 项目级在本进程内被用户确认过当前内容
 * 才是 approved（派发时宿主当场弹窗，或 Bot 页确认）。只在宿主内存里，重启后要再确认。
 */
export const BotApprovalSchema = Type.Union([
	Type.Literal("builtin"),
	Type.Literal("approved"),
	Type.Literal("pending"),
]);
export type BotApproval = Static<typeof BotApprovalSchema>;

/** ready = 可派发；unapproved = 派发时宿主弹窗确认后才派发；invalid / conflict / draft 不可派发，原因见 issues。 */
export const BotStateSchema = Type.Union([
	Type.Literal("ready"),
	Type.Literal("invalid"),
	Type.Literal("conflict"),
	Type.Literal("unapproved"),
	Type.Literal("draft"),
]);
export type BotState = Static<typeof BotStateSchema>;

/** 稳定错误码 + 参数；文案（中英）归界面。 */
export const BOT_ISSUE_CODES = [
	"frontmatter-missing",
	"yaml-invalid",
	"name-missing",
	"field-type",
	"id-invalid",
	"memory-invalid",
	"schedule-invalid",
	"playbooks-invalid",
	"id-conflict",
	"name-conflict",
	"name-reserved",
	"needs-approval",
	"bundled-unverified",
	"draft",
] as const;
export type BotIssueCode = (typeof BOT_ISSUE_CODES)[number];
export const BotIssueSchema = Type.Object(
	{
		code: Type.Union([
			Type.Literal("frontmatter-missing"),
			Type.Literal("yaml-invalid"),
			Type.Literal("name-missing"),
			Type.Literal("field-type"),
			Type.Literal("id-invalid"),
			Type.Literal("memory-invalid"),
			Type.Literal("schedule-invalid"),
			Type.Literal("playbooks-invalid"),
			Type.Literal("id-conflict"),
			Type.Literal("name-conflict"),
			Type.Literal("name-reserved"),
			Type.Literal("needs-approval"),
			Type.Literal("bundled-unverified"),
			Type.Literal("draft"),
		]),
		params: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number()]))),
	},
	{ additionalProperties: false },
);
export type BotIssue = Static<typeof BotIssueSchema>;

export const BotSummarySchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		name: Type.String(),
		description: Type.String(),
		source: BotSourceSchema,
		/** 形象标识；取值由界面单定，后端原样透传。 */
		avatar: Type.Optional(Type.String()),
		approval: BotApprovalSchema,
		/** 磁盘提示：这份内容以前被确认过（只用于确认窗里提示，不免除确认）。 */
		confirmedBefore: Type.Boolean(),
		state: BotStateSchema,
		issues: Type.Array(BotIssueSchema),
		model: Type.Optional(Type.String()),
		tools: Type.Array(Type.String()),
		memory: Type.Optional(BotMemoryLayerSchema),
		/** 停用的 bot 留在名册里，但不可派发，定时任务也不触发；主 bot 不能停用。 */
		enabled: Type.Boolean(),
		memoryAccess: BotMemoryAccessSchema,
		permission: BotPermissionSchema,
		/** MCP 服务白名单：只在定义文件列了服务时出现；缺省 = 全部只读 MCP 服务。 */
		mcpServers: Type.Optional(Type.Array(Type.String())),
		/** 技能白名单：定义文件写了 `skills:` 就出现（可为空）。子 bot 缺省或空 = 不给技能；主 bot 缺省 = 全部技能。 */
		skills: Type.Optional(Type.Array(Type.String())),
		/** Pi 插件白名单：定义文件写了 `extensions:` 就出现（可为空）。语义见 BotDraftSchema.extensions。 */
		extensions: Type.Optional(Type.Array(Type.String())),
		schedule: Type.Array(BotScheduleEntrySchema),
		playbooks: Type.Array(Type.String()),
		/** 是否有一次运行正在进行（按运行索引）。 */
		working: Type.Boolean(),
		/** 是主 bot（主会话读这份定义）。 */
		main: Type.Boolean(),
		/** 用户级定义覆盖了同 id 的自带定义；删掉自己的就回到自带的。 */
		overridesBuiltin: Type.Boolean(),
		/** 文件内容摘要（sha256）；确认时回传，防止确认到界面没看到的内容。 */
		digest: Type.Optional(Type.String()),
		path: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type BotSummary = Static<typeof BotSummarySchema>;

export const BotDetailSchema = Type.Object(
	{ ...BotSummarySchema.properties, prompt: Type.String() },
	{ additionalProperties: false },
);
export type BotDetail = Static<typeof BotDetailSchema>;

/** 新建或修改用户级定义；不带 id = 新建（宿主生成 id）。 */
export const BotDraftSchema = Type.Object(
	{
		id: Type.Optional(Type.String({ minLength: 1 })),
		name: Type.String({ minLength: 1, maxLength: 80 }),
		description: Type.String({ maxLength: 2000 }),
		prompt: Type.String({ maxLength: 100_000 }),
		tools: Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 200 }),
		model: Type.Optional(Type.String({ minLength: 1 })),
		memory: Type.Optional(BotMemoryLayerSchema),
		/** 缺省 = 启用 / 两层可读写 / 逐次确认（写回文件时省略默认值）。 */
		enabled: Type.Optional(Type.Boolean()),
		memoryAccess: Type.Optional(BotMemoryAccessSchema),
		permission: Type.Optional(BotPermissionSchema),
		/** 缺省或空 = 全部只读 MCP 服务；列了就只给这些（未知名字照样保留）。 */
		mcpServers: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 200 })),
		/** 子 bot：缺省或空 = 不给技能；主 bot：缺省 = 全部技能（宿主追加的与工作方案总在）。写了就只给这些，未知名字保留。 */
		skills: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 500 })),
		/**
		 * 用户装的第三方 Pi 插件（npm / git / 本地包）的白名单，按包名（package.json 的 name；npm 源即包名，
		 * 没有 package.json 的本地文件按 listConfiguredPackages 的 source）。子 bot：缺省或空 = 不加载第三方插件（与原来相同）；
		 * 主 bot：缺省 = 全部。写了就只加载这些，未知名字保留。宿主内置与第一方插件（`@gyoungwe/*`、内置包、
		 * 带 plugin.manifest.json 或 `drone` 声明的包）不受这份名单管，照旧加载。
		 */
		extensions: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { maxItems: 200 })),
		schedule: Type.Optional(Type.Array(BotScheduleEntrySchema, { maxItems: 50 })),
		playbooks: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 50 })),
		avatar: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
	},
	{ additionalProperties: false },
);
export type BotDraft = Static<typeof BotDraftSchema>;

export const BotRunStatusSchema = Type.Union([
	Type.Literal("running"),
	Type.Literal("done"),
	Type.Literal("error"),
	Type.Literal("aborted"),
	/** 运行时宿主进程退出，启动时由残留的 running 标成这个状态。 */
	Type.Literal("interrupted"),
]);

/** 运行索引的一条：每次 bot 运行一条，键不绑项目（projectDir 可空）。 */
export const BotRunRecordSchema = Type.Object(
	{
		runId: Type.String({ minLength: 1 }),
		botId: Type.String({ minLength: 1 }),
		botName: Type.String(),
		source: BotSourceSchema,
		parentSessionId: Type.Optional(Type.String({ minLength: 1 })),
		childSessionId: Type.Optional(Type.String({ minLength: 1 })),
		projectDir: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		startedAt: Type.Number(),
		endedAt: Type.Optional(Type.Number()),
		status: BotRunStatusSchema,
		sessionFile: Type.Optional(Type.String({ minLength: 1 })),
		error: Type.Optional(Type.String()),
		/** 本次运行的任务目标或指令标题（截断首行摘要）。 */
		task: Type.Optional(Type.String()),
		/** 运行完成后的简短结论摘要。 */
		summary: Type.Optional(Type.String()),
		/** 这次运行的交接（任务书与回报）编号；没有任务书的运行没有（旧记录也没有）。 */
		handoffId: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);
export type BotRunRecord = Static<typeof BotRunRecordSchema>;

export const BotRunPageSchema = Type.Object(
	{
		runs: Type.Array(BotRunRecordSchema),
		total: Type.Integer({ minimum: 0 }),
		offset: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type BotRunPage = Static<typeof BotRunPageSchema>;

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

/** B4: custom entry type emitted by `@gyoungwe/pi-bots` `bot_propose` tool. */
export const BOT_PROPOSAL_CUSTOM_TYPE = "pi-bots:proposal" as const;

export const BotProposalDraftSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 64 }),
		name: Type.String({ minLength: 1, maxLength: 80 }),
		description: Type.String({ maxLength: 500 }),
		tools: Type.Array(Type.String()),
		skills: Type.Array(Type.String()),
		extensions: Type.Array(Type.String()),
		memory: Type.Optional(BotMemoryLayerSchema),
		memoryAccess: Type.Partial(BotMemoryAccessSchema),
		permission: BotPermissionSchema,
		calls: Type.Union([Type.Literal("*"), Type.Array(Type.String())]),
		avatar: Type.Optional(Type.String()),
		body: Type.String(),
	},
	{ additionalProperties: false },
);
export type BotProposalDraft = Static<typeof BotProposalDraftSchema>;

export const BotProposalDetailsSchema = Type.Object(
	{
		v: Type.Literal(1),
		kind: Type.Literal("bot-proposal"),
		draft: BotProposalDraftSchema,
		markdown: Type.String(),
		targetPath: Type.String(),
		conflicts: Type.Array(Type.String()),
		traceId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	},
	{ additionalProperties: false },
);
export type BotProposalDetails = Static<typeof BotProposalDetailsSchema>;

const CreateFromProposalSchema = Type.Object(
	{
		draft: BotProposalDraftSchema,
		overwrite: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type CreateBotFromProposalInput = Static<typeof CreateFromProposalSchema>;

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
}
