import { type Static, Type } from "typebox";
import type {
	CatalogPackage,
	CatalogPackageType,
	CatalogSearchResult,
	ConfiguredPackageInfo,
	PackageLifecycleReceipt,
} from "../packages";
import type { RegistryPluginMetadata } from "../plugin-sources";
import { Sha256Schema } from "./common-schemas";
import { defineDomain } from "./define";

const CatalogPackageTypeSchema = Type.Union([
	Type.Literal(""),
	Type.Literal("extension"),
	Type.Literal("skill"),
	Type.Literal("prompt"),
	Type.Literal("theme"),
]);

const CatalogPackageSchema = Type.Object(
	{
		name: Type.String({ minLength: 1 }),
		description: Type.String(),
		author: Type.String(),
		types: Type.Array(Type.String()),
		downloads: Type.Number({ minimum: 0 }),
		updatedAt: Type.Number(),
		installSource: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);

const CatalogSearchResultSchema = Type.Object(
	{
		packages: Type.Array(CatalogPackageSchema),
		total: Type.Integer({ minimum: 0 }),
		page: Type.Integer({ minimum: 1 }),
		pageSize: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

const SearchCatalogArgsSchema = Type.Union([
	Type.Tuple([Type.String()]),
	Type.Tuple([Type.String(), Type.Union([CatalogPackageTypeSchema, Type.Undefined()])]),
	Type.Tuple([
		Type.String(),
		Type.Union([CatalogPackageTypeSchema, Type.Undefined()]),
		Type.Union([Type.Integer({ minimum: 1 }), Type.Undefined()]),
	]),
]);

const ConfiguredPackageInfoSchema = Type.Object(
	{
		source: Type.String({ minLength: 1 }),
		scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
	},
	{ additionalProperties: false },
);

const PackageLifecycleEventSchema = Type.Object(
	{
		type: Type.Union([
			Type.Literal("staged"),
			Type.Literal("verified"),
			Type.Literal("enabled"),
			Type.Literal("disabled"),
			Type.Literal("drained"),
			Type.Literal("reloaded"),
			Type.Literal("reload_deferred"),
			Type.Literal("rolled_back"),
			Type.Literal("failed"),
		]),
		at: Type.Number({ minimum: 0 }),
		sessionId: Type.Optional(Type.String({ minLength: 1 })),
		detail: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

const PackageLifecycleErrorSchema = Type.Object(
	{
		code: Type.Union([
			Type.Literal("invalid-source"),
			Type.Literal("builtin"),
			Type.Literal("not-installed"),
			Type.Literal("unavailable"),
			Type.Literal("operation-failed"),
		]),
		message: Type.String({ minLength: 1 }),
		retryable: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export const PackageLifecycleReceiptSchema = Type.Object(
	{
		operation: Type.Union([
			Type.Literal("install"),
			Type.Literal("update"),
			Type.Literal("rollback"),
			Type.Literal("remove"),
		]),
		packageName: Type.String({ minLength: 1 }),
		source: Type.String({ minLength: 1 }),
		scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
		status: Type.Union([Type.Literal("succeeded"), Type.Literal("failed")]),
		effect: Type.Union([Type.Literal("current-session"), Type.Literal("app-restart")]),
		version: Type.Optional(Type.String({ minLength: 1 })),
		previousVersion: Type.Optional(Type.String({ minLength: 1 })),
		events: Type.Array(PackageLifecycleEventSchema),
		error: Type.Optional(PackageLifecycleErrorSchema),
		reloadedSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
		deferredSessionIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	},
	{ additionalProperties: false },
);

const RegistryPluginMetadataSchema = Type.Object(
	{
		name: Type.String({ minLength: 1 }),
		version: Type.Optional(Type.String({ minLength: 1 })),
		description: Type.Optional(Type.String()),
		capabilities: Type.Array(Type.String()),
		tools: Type.Array(Type.String()),
		permissions: Type.Optional(Type.Unknown()),
		hosts: Type.Array(Type.String()),
		packageKind: Type.Union([Type.Literal("pi"), Type.Literal("desktop-ui")]),
		manifestDeclared: Type.Boolean(),
	},
	{ additionalProperties: false },
);

/** A git commit SHA (git sources) or a SHA-256 content hash (local sources) the user confirmed. */
const IntegritySchema = Type.String({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" });

const PackageSourceRequestSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("git"),
			url: Type.String({ minLength: 1, maxLength: 4096 }),
			ref: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{ kind: Type.Literal("local"), path: Type.String({ minLength: 1, maxLength: 4096 }) },
		{ additionalProperties: false },
	),
]);
/** Where a third-party Pi package comes from when it is not installed from npm. */
export type PackageSourceRequest = Static<typeof PackageSourceRequestSchema>;

const packageSourceIdentity = {
	packageName: Type.String({ minLength: 1 }),
	version: Type.Optional(Type.String({ minLength: 1 })),
	kind: Type.Union([Type.Literal("git"), Type.Literal("local")]),
	/** Normalized git URL or absolute local path. */
	source: Type.String({ minLength: 1 }),
	ref: Type.Optional(Type.String({ minLength: 1 })),
	/** Resolved git commit (git sources only). */
	commit: Type.Optional(Type.String({ pattern: "^[0-9a-f]{40}$" })),
	/** SHA-256 over the staged files (excluding `.git`; git also excludes installed `node_modules`). */
	contentSha256: Sha256Schema,
	/** Value to pass back as `integrity`: the commit for git, `contentSha256` for local. */
	integrity: IntegritySchema,
};

const PackageSourcePreviewSchema = Type.Object(
	{
		...packageSourceIdentity,
		description: Type.Optional(Type.String()),
		/** Declared `pi.extensions` (or conventional `extensions/` files) — the code that will run. */
		extensions: Type.Array(Type.String()),
		skills: Type.Array(Type.String()),
		/** Runtime `dependencies` that will be installed with `--ignore-scripts` (git only). */
		dependencies: Type.Array(Type.String()),
		files: Type.Integer({ minimum: 0 }),
		bytes: Type.Integer({ minimum: 0 }),
		/** An installed package already uses this name; installing is refused. */
		conflict: Type.Union([Type.Null(), Type.Unsafe<ConfiguredPackageInfo>(ConfiguredPackageInfoSchema)]),
	},
	{ additionalProperties: false },
);
/** What the user confirms before `installPluginSource`; `integrity` binds the confirmation to these files. */
export type PackageSourcePreview = Static<typeof PackageSourcePreviewSchema>;

const PackageSourceRecordSchema = Type.Object(
	{
		...packageSourceIdentity,
		installPath: Type.String({ minLength: 1 }),
		installedAt: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);
/** Durable integrity record of a git/local package staged under the app-owned source root. */
export type PackageSourceRecord = Static<typeof PackageSourceRecordSchema>;

const PackageSourceInstallResultSchema = Type.Object(
	{
		receipt: Type.Unsafe<PackageLifecycleReceipt>(PackageLifecycleReceiptSchema),
		/** Present only when the install succeeded and the record was read back. */
		record: Type.Optional(PackageSourceRecordSchema),
	},
	{ additionalProperties: false },
);
export type PackageSourceInstallResult = Static<typeof PackageSourceInstallResultSchema>;

export const UpdateInstalledSkillInputSchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 256 }),
		skillPath: Type.String({ minLength: 1, maxLength: 4096 }),
		repoUrl: Type.String({ minLength: 1, maxLength: 4096 }),
	},
	{ additionalProperties: false },
);
export type UpdateInstalledSkillInput = Static<typeof UpdateInstalledSkillInputSchema>;

export const UpdateInstalledSkillResultSchema = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 256 }),
		repository: Type.String({ minLength: 1, maxLength: 4096 }),
		updatedFiles: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type UpdateInstalledSkillResult = Static<typeof UpdateInstalledSkillResultSchema>;

export const ThirdPartyNpmUpdateInfoSchema = Type.Object(
	{
		source: Type.String({ minLength: 1 }),
		packageName: Type.String({ minLength: 1 }),
		scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
		currentVersion: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		latestVersion: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
		updateAvailable: Type.Boolean(),
		error: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type ThirdPartyNpmUpdateInfo = Static<typeof ThirdPartyNpmUpdateInfoSchema>;

export const ThirdPartyNpmUpdateResultSchema = Type.Object(
	{
		receipt: Type.Unsafe<PackageLifecycleReceipt>(PackageLifecycleReceiptSchema),
		previousVersion: Type.Optional(Type.String({ minLength: 1 })),
		version: Type.Optional(Type.String({ minLength: 1 })),
		configured: Type.Array(Type.Unsafe<ConfiguredPackageInfo>(ConfiguredPackageInfoSchema)),
	},
	{ additionalProperties: false },
);
export type ThirdPartyNpmUpdateResult = Static<typeof ThirdPartyNpmUpdateResultSchema>;

/** Host API contract for pi.dev community package discovery and management. */
export const PackagesContract = defineDomain("packages", {
	methods: {
		searchCatalog: {
			// Keep the legacy query/type/page call shape, including omitted optional
			// values used by the catalog store.
			args: SearchCatalogArgsSchema,
			result: Type.Unsafe<CatalogSearchResult>(CatalogSearchResultSchema),
		},
		/** Latest published npm version per package name (null when unknown/offline). */
		latestPackageVersions: {
			args: Type.Tuple([Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 })]),
			result: Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()])),
		},
		/** Manifest declarations fetched from the npm registry before installation. */
		pluginPackageMetadata: {
			args: Type.Tuple([Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 })]),
			result: Type.Record(
				Type.String(),
				Type.Union([Type.Null(), Type.Unsafe<RegistryPluginMetadata>(RegistryPluginMetadataSchema)]),
			),
		},
		/** `[name, version]`: installs exactly the version the user confirmed (`npm:<name>@<version>`). */
		installPackage: {
			args: Type.Tuple([Type.String({ minLength: 1 }), Type.String({ minLength: 1 })]),
			result: Type.Unsafe<PackageLifecycleReceipt>(PackageLifecycleReceiptSchema),
		},
		updatePackage: {
			args: Type.Tuple([Type.String({ minLength: 1 })]),
			result: Type.Unsafe<PackageLifecycleReceipt>(PackageLifecycleReceiptSchema),
		},
		rollbackPackage: {
			args: Type.Tuple([Type.String({ minLength: 1 }), Type.String({ minLength: 1 })]),
			result: Type.Unsafe<PackageLifecycleReceipt>(PackageLifecycleReceiptSchema),
		},
		removePackage: {
			args: Type.Tuple([
				Type.String({ minLength: 1 }),
				Type.Union([Type.Literal("user"), Type.Literal("project")]),
			]),
			result: Type.Unsafe<PackageLifecycleReceipt>(PackageLifecycleReceiptSchema),
		},
		listConfiguredPackages: {
			args: Type.Tuple([]),
			result: Type.Array(Type.Unsafe<ConfiguredPackageInfo>(ConfiguredPackageInfoSchema)),
		},
		/** Fetch/copy a git or local Pi package into a temporary snapshot and describe it; changes nothing. */
		previewPluginSource: {
			args: Type.Tuple([PackageSourceRequestSchema]),
			result: PackageSourcePreviewSchema,
		},
		/** Re-resolve, require the previewed integrity, stage into the app-owned root and install (user scope). */
		installPluginSource: {
			args: Type.Tuple([PackageSourceRequestSchema, IntegritySchema]),
			result: PackageSourceInstallResultSchema,
		},
		listPluginSources: {
			args: Type.Tuple([]),
			result: Type.Array(PackageSourceRecordSchema),
		},
		/** Update a single installed GitHub-backed skill under ~/.agents/skills or ~/.pi/agent/skills. */
		updateInstalledSkill: {
			args: Type.Tuple([UpdateInstalledSkillInputSchema]),
			result: UpdateInstalledSkillResultSchema,
		},
		/** Check npm registry for updates to installed third-party npm Pi extensions (excludes first-party/local/git). */
		checkThirdPartyNpmUpdates: {
			args: Type.Union([
				Type.Tuple([]),
				Type.Tuple([Type.Union([Type.String({ minLength: 1 }), Type.Undefined()])]),
			]),
			result: Type.Array(ThirdPartyNpmUpdateInfoSchema),
		},
		/** In-place update for a third-party npm Pi extension (validates project trust & rejects @gyoungwe/*). */
		updateThirdPartyNpmPackage: {
			args: Type.Union([
				Type.Tuple([
					Type.String({ minLength: 1 }),
					Type.Union([Type.Literal("user"), Type.Literal("project")]),
				]),
				Type.Tuple([
					Type.String({ minLength: 1 }),
					Type.Union([Type.Literal("user"), Type.Literal("project")]),
					Type.Union([Type.String({ minLength: 1 }), Type.Undefined()]),
				]),
			]),
			result: ThirdPartyNpmUpdateResultSchema,
		},
	},
});

export interface PackagesApi {
	/** 搜索 pi.dev 社区包目录（服务端模糊匹配名称/描述/作者，50 条/页） */
	searchCatalog(query: string, type?: CatalogPackageType | "", page?: number): Promise<CatalogSearchResult>;
	/** 安装社区包的确切版本（npm:<name>@<version>，即确认框里显示的版本，用户级）；返回可审计的生命周期回执 */
	installPackage(name: string, version: string): Promise<PackageLifecycleReceipt>;
	/** 更新已配置社区包到 registry 最新版本；返回可审计的生命周期回执 */
	updatePackage(name: string): Promise<PackageLifecycleReceipt>;
	rollbackPackage(name: string, version: string): Promise<PackageLifecycleReceipt>;
	/** 卸载已配置的包（按 source + scope 移除并持久化）；返回可审计的生命周期回执 */
	removePackage(source: string, scope: "user" | "project"): Promise<PackageLifecycleReceipt>;
	/** 列出 settings.json 已配置的包（「已安装」态匹配用） */
	listConfiguredPackages(): Promise<ConfiguredPackageInfo[]>;
	/** 查询 npm 上的最新版本（离线或失败返回 null）。 */
	latestPackageVersions(names: string[]): Promise<Record<string, string | null>>;
	pluginPackageMetadata(names: string[]): Promise<Record<string, RegistryPluginMetadata | null>>;
	/** 预览 git / 本地 Pi 插件（只读）：包名、版本、将运行的扩展、提交或内容哈希、冲突 */
	previewPluginSource(request: PackageSourceRequest): Promise<PackageSourcePreview>;
	/** 用户确认后安装：完整性不一致即拒绝；暂存到应用目录后经现有生命周期安装（用户级） */
	installPluginSource(request: PackageSourceRequest, integrity: string): Promise<PackageSourceInstallResult>;
	/** 已安装 git / 本地插件的完整性记录 */
	listPluginSources(): Promise<PackageSourceRecord[]>;
	/** 从上游 GitHub 仓库更新单个已安装技能目录（仅限用户技能目录，绝不覆写本地源码工作树） */
	updateInstalledSkill(input: UpdateInstalledSkillInput): Promise<UpdateInstalledSkillResult>;
	/** 检查已安装的第三方 npm Pi 扩展是否有新版本（排除首方锁版与本地/git 源） */
	checkThirdPartyNpmUpdates(cwd?: string): Promise<ThirdPartyNpmUpdateInfo[]>;
	/** 原地升级已安装的第三方 npm Pi 扩展（project 级重校验项目信任与规范路径，拒绝首方包） */
	updateThirdPartyNpmPackage(
		source: string,
		scope: "user" | "project",
		cwd?: string,
	): Promise<ThirdPartyNpmUpdateResult>;
}

/** Schema-derived package types retained for adapters that need explicit signatures. */
export type PackagesSchemaTypes = {
	searchCatalog: [query: string, type?: CatalogPackageType | "", page?: number];
	installPackage: [name: string, version: string];
	updatePackage: [name: string];
	rollbackPackage: [name: string, version: string];
	removePackage: [source: string, scope: "user" | "project"];
	listConfiguredPackages: [];
};

/** Keep the shared domain types discoverable alongside the contract. */
export type { CatalogPackage, CatalogPackageType, CatalogSearchResult, ConfiguredPackageInfo };
