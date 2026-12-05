import { type Static, Type } from "typebox";
import type { McpConfigSnapshot, McpPreset, McpStatus, McpStatusEvent } from "../mcp";
import type { McpDiagnostic } from "../mcp-external";
import { defineDomain } from "./define";

const OptionalCwdArgs = Type.Union([
	Type.Tuple([]),
	Type.Tuple([Type.Union([Type.String(), Type.Undefined()])]),
]);

const ServerStatusSchema = Type.Object(
	{
		name: Type.String({ minLength: 1 }),
		status: Type.Union([
			Type.Literal("connected"),
			Type.Literal("cached"),
			Type.Literal("failed"),
			Type.Literal("needs-auth"),
			Type.Literal("not-connected"),
			Type.Literal("disabled"),
			Type.Literal("blocked"),
		]),
		toolCount: Type.Integer({ minimum: 0 }),
		directToolCount: Type.Optional(Type.Integer({ minimum: 0 })),
		resourceCount: Type.Optional(Type.Integer({ minimum: 0 })),
		failedAgoSeconds: Type.Optional(Type.Number({ minimum: 0 })),
		disabled: Type.Boolean(),
		listenState: Type.Optional(Type.String()),
		catalogStale: Type.Optional(Type.Boolean()),
		blockedReason: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

const StatusSchema = Type.Object(
	{
		version: Type.Literal(1),
		servers: Type.Array(ServerStatusSchema),
		totalTools: Type.Integer({ minimum: 0 }),
		totalResources: Type.Integer({ minimum: 0 }),
		connectedCount: Type.Integer({ minimum: 0 }),
		disabledCount: Type.Integer({ minimum: 0 }),
		runtime: Type.Optional(
			Type.Union([Type.Literal("missing"), Type.Literal("starting"), Type.Literal("running")]),
		),
	},
	{ additionalProperties: false },
);

const ConfigServerSchema = Type.Object(
	{
		name: Type.String({ minLength: 1 }),
		transport: Type.Union([
			Type.Literal("stdio"),
			Type.Literal("http"),
			Type.Literal("socket"),
			Type.Literal("unknown"),
		]),
		command: Type.Optional(Type.String()),
		url: Type.Optional(Type.String()),
		disabled: Type.Boolean(),
		scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
		sourcePath: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);

const ConfigSchema = Type.Object(
	{
		path: Type.String({ minLength: 1 }),
		cwd: Type.Union([Type.String(), Type.Null()]),
		servers: Type.Array(ConfigServerSchema),
		diagnostics: Type.Optional(
			Type.Array(
				Type.Unsafe<McpDiagnostic>(
					Type.Object(
						{
							server: Type.String({ minLength: 1 }),
							severity: Type.Union([Type.Literal("warning"), Type.Literal("error")]),
							code: Type.String({ minLength: 1 }),
							message: Type.String({ minLength: 1 }),
						},
						{ additionalProperties: false },
					),
				),
			),
		),
	},
	{ additionalProperties: false },
);

const Sha256Schema = Type.String({ pattern: "^[0-9a-f]{64}$" });
const ManifestUrlSchema = Type.String({ minLength: 9, maxLength: 4096, pattern: "^https://" });

/** One MCP server described by a manifest URL; only command/args or an https URL — never env or headers. */
const McpManifestServerSchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 64 }),
		description: Type.Optional(Type.String({ maxLength: 1000 })),
		transport: Type.Union([Type.Literal("stdio"), Type.Literal("http")]),
		command: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
		args: Type.Optional(Type.Array(Type.String({ maxLength: 1024 }), { maxItems: 64 })),
		url: Type.Optional(Type.String({ minLength: 9, maxLength: 4096 })),
		protocol: Type.Optional(Type.Union([Type.Literal("2026-07-28"), Type.Literal("auto")])),
	},
	{ additionalProperties: false },
);
export type McpManifestServer = Static<typeof McpManifestServerSchema>;

const McpManifestPreviewSchema = Type.Object(
	{
		manifestUrl: Type.String({ minLength: 1 }),
		finalUrl: Type.String({ minLength: 1 }),
		sha256: Sha256Schema,
		bytes: Type.Integer({ minimum: 0 }),
		server: McpManifestServerSchema,
		/** A server with the same name is already configured; installing would be refused. */
		conflict: Type.Boolean(),
	},
	{ additionalProperties: false },
);
/** What the user confirms before `addFromManifest`; `sha256` binds the confirmation to these bytes. */
export type McpManifestPreview = Static<typeof McpManifestPreviewSchema>;

const McpManifestReceiptSchema = Type.Object(
	{
		manifestUrl: Type.String({ minLength: 1 }),
		finalUrl: Type.String({ minLength: 1 }),
		sha256: Sha256Schema,
		server: McpManifestServerSchema,
		configPath: Type.String({ minLength: 1 }),
		config: Type.Unsafe<McpConfigSnapshot>(ConfigSchema),
	},
	{ additionalProperties: false },
);
/** Install receipt: manifest identity plus the read-back user-level MCP configuration. */
export type McpManifestReceipt = Static<typeof McpManifestReceiptSchema>;

/** MCP status/configuration host API. Mutations remain desktop-only. */
export const McpContract = defineDomain("mcp", {
	methods: {
		getStatus: {
			args: OptionalCwdArgs,
			result: Type.Unsafe<McpStatus>(StatusSchema),
		},
		getConfig: {
			args: OptionalCwdArgs,
			result: Type.Unsafe<McpConfigSnapshot>(ConfigSchema),
		},
		setServerEnabled: {
			args: Type.Union([
				Type.Tuple([Type.String({ minLength: 1 }), Type.Boolean()]),
				Type.Tuple([
					Type.String({ minLength: 1 }),
					Type.Boolean(),
					Type.Union([Type.String(), Type.Undefined()]),
				]),
			]),
			result: Type.Unsafe<McpConfigSnapshot>(ConfigSchema),
		},
		openConfig: {
			args: OptionalCwdArgs,
			result: Type.Void(),
		},
		addPreset: {
			args: Type.Tuple([
				Type.Union([
					Type.Literal("playwright"),
					Type.Literal("playwright-chrome"),
					Type.Literal("mcp-fetch"),
					Type.Literal("mcp-filesystem"),
					Type.Literal("mcp-memory"),
					Type.Literal("mcp-git"),
					Type.Literal("mcp-sequential-thinking"),
					Type.Literal("mcp-time"),
				]),
			]),
			result: Type.Unsafe<McpConfigSnapshot>(ConfigSchema),
		},
		/** Download and validate an MCP manifest (https, 64 KiB) without changing configuration. */
		previewManifest: {
			args: Type.Tuple([ManifestUrlSchema]),
			result: McpManifestPreviewSchema,
		},
		/** Re-download, require the previewed SHA-256, add the server to user-level mcp.json and read back. */
		addFromManifest: {
			args: Type.Tuple([ManifestUrlSchema, Sha256Schema]),
			result: McpManifestReceiptSchema,
		},
		/** Remove a configured MCP server from project `.pi/mcp.json` or user `<agentDir>/mcp.json`. */
		removeServer: {
			args: Type.Union([
				Type.Tuple([Type.String({ minLength: 1 })]),
				Type.Tuple([Type.String({ minLength: 1 }), Type.Union([Type.String(), Type.Undefined()])]),
			]),
			result: Type.Unsafe<McpConfigSnapshot>(ConfigSchema),
		},
		/** Safely trash/remove a direct user/project skill folder under `<agentDir>/skills/` or `<cwd>/.pi/skills/`. */
		removeUserSkill: {
			args: Type.Union([
				Type.Tuple([Type.String({ minLength: 1 })]),
				Type.Tuple([Type.String({ minLength: 1 }), Type.Union([Type.String(), Type.Undefined()])]),
			]),
			result: Type.Void(),
		},
	},
	events: {
		event: Type.Unsafe<McpStatusEvent>(
			Type.Object({ cwd: Type.String(), status: StatusSchema }, { additionalProperties: false }),
		),
	},
});

export interface McpApi {
	getMcpStatus(cwd?: string): Promise<McpStatus>;
	getMcpConfig(cwd?: string): Promise<McpConfigSnapshot>;
	setMcpServerEnabled(name: string, enabled: boolean, cwd?: string): Promise<McpConfigSnapshot>;
	openMcpConfig(cwd?: string): Promise<void>;
	/** 一键接入预设 MCP（写入用户级 mcp.json，已存在则只重新启用） */
	addMcpPreset(id: McpPreset["id"]): Promise<McpConfigSnapshot>;
	/** 预览 MCP 清单 URL（只读）：返回服务器定义与 SHA-256，供用户确认将要启动的命令/地址 */
	previewMcpManifest(url: string): Promise<McpManifestPreview>;
	/** 用户确认后安装：重新下载并校验预览时的 SHA-256，写入用户级 mcp.json，重载会话并回读 */
	addMcpFromManifest(url: string, sha256: string): Promise<McpManifestReceipt>;
	/** 从项目或用户级 mcp.json 移除指定 MCP 服务器并回读配置 */
	removeMcpServer(name: string, cwd?: string): Promise<McpConfigSnapshot>;
	/** 安全移除用户/项目级单个技能目录（移入回收站） */
	removeUserSkill(skillPath: string, cwd?: string): Promise<void>;
	onMcpEvent(cb: (event: McpStatusEvent) => void): () => void;
}

export type McpSchemaTypes = {
	getStatus: [cwd?: string];
	getConfig: [cwd?: string];
	setServerEnabled: [name: string, enabled: boolean, cwd?: string];
	openConfig: [cwd?: string];
	addPreset: [id: McpPreset["id"]];
	previewManifest: [url: string];
	addFromManifest: [url: string, sha256: string];
	removeServer: [name: string, cwd?: string];
	removeUserSkill: [skillPath: string, cwd?: string];
};

export type { McpConfigSnapshot, McpStatus };
