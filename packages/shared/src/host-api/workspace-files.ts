import { type Static, Type } from "typebox";
import { CwdSchema } from "./common-schemas";
import { type ClientOf, defineDomain } from "./define";

/** 单层目录默认最多返回条目数，避免超大目录卡死主进程或渲染端。 */
export const WORKSPACE_DIR_MAX_ENTRIES = 200;

export const WorkspaceDirEntryKindSchema = Type.Union([Type.Literal("dir"), Type.Literal("file")]);
export type WorkspaceDirEntryKind = Static<typeof WorkspaceDirEntryKindSchema>;

export const WorkspaceDirEntrySchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 512 }),
		path: Type.String({ minLength: 1, maxLength: 4096 }),
		relativePath: Type.String({ minLength: 1, maxLength: 4096 }),
		kind: WorkspaceDirEntryKindSchema,
		ext: Type.Optional(Type.String({ maxLength: 64 })),
		size: Type.Optional(Type.Number({ minimum: 0 })),
		mtimeMs: Type.Optional(Type.Number({ minimum: 0 })),
		isImage: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type WorkspaceDirEntry = Static<typeof WorkspaceDirEntrySchema>;

export const WorkspaceDirListingSchema = Type.Object(
	{
		root: CwdSchema,
		dir: CwdSchema,
		entries: Type.Array(WorkspaceDirEntrySchema, { maxItems: 500 }),
		truncated: Type.Boolean(),
		totalCount: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type WorkspaceDirListing = Static<typeof WorkspaceDirListingSchema>;

export const ListWorkspaceDirInputSchema = Type.Object(
	{
		cwd: CwdSchema,
		subPath: Type.Optional(Type.String({ maxLength: 2048 })),
		showHidden: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type ListWorkspaceDirInput = Static<typeof ListWorkspaceDirInputSchema>;

/** 工作目录只读文件树契约：按单层目录懒加载，不递归全扫，严格限制在 cwd 内。 */
export const WorkspaceFilesContract = defineDomain("workspaceFiles", {
	methods: {
		listWorkspaceDir: {
			args: Type.Tuple([ListWorkspaceDirInputSchema]),
			result: WorkspaceDirListingSchema,
			access: "desktop",
		},
	},
});

export type WorkspaceFilesApi = ClientOf<typeof WorkspaceFilesContract>;
