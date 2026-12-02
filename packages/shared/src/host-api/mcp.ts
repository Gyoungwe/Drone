import { Type } from "typebox";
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
	onMcpEvent(cb: (event: McpStatusEvent) => void): () => void;
}

export type McpSchemaTypes = {
	getStatus: [cwd?: string];
	getConfig: [cwd?: string];
	setServerEnabled: [name: string, enabled: boolean, cwd?: string];
	openConfig: [cwd?: string];
	addPreset: [id: McpPreset["id"]];
};

export type { McpConfigSnapshot, McpStatus };
