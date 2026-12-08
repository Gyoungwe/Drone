import { Type } from "typebox";
import type { PreviewKind } from "../file-types";
import { BUILTIN_RESEARCH_SKILL_SOURCE_IDS, type BuiltinResearchSkillSource } from "../research-skill-update";
import type { SavedTabs, UiState } from "../session";

export interface ResourcePreviewResult {
	encoding?: string;
	compression?: "gzip";
	path: string;
	name: string;
	mimeType: string;
	size: number;
	kind: "text" | "image" | "pdf" | "binary";
	/** 注册表给出的细分预览类型（P1）；旧调用方可忽略 */
	previewKind?: PreviewKind;
	text?: string;
	data?: string;
	truncated?: boolean;
}

/** 图上的一处标注：坐标为相对图像/页面宽高的比例（0–1） */
export interface FigureAnnotation {
	id: string;
	x: number;
	y: number;
	text: string;
	createdAt: string;
}

/** A user-dropped file copied into the app-owned session attachment store. */
export interface ImportedAttachment {
	path: string;
	name: string;
	bytes: number;
}

/** pi-knowledge 与 pi-research 引导配置（写入 ~/.pi/agent/settings.json） */
export interface KnowledgeVaultConfig {
	vault: string | null;
	enabled: boolean;
	contactEmail?: string | null;
	suggestedEmail?: string | null;
	profile?: "hybrid" | "project" | "literature";
	reviewMode?: "automatic" | "strict";
}

export const AppInfoSchema = Type.Object(
	{
		name: Type.String(),
		version: Type.String(),
		shellVersion: Type.Optional(Type.String()),
		coreSource: Type.Optional(Type.Union([Type.Literal("builtin"), Type.Literal("hot-slot")])),
		shellAbi: Type.Optional(Type.String()),
		electron: Type.String(),
		chrome: Type.String(),
		node: Type.String(),
		platform: Type.String(),
		arch: Type.String(),
		repoUrl: Type.String(),
	},
	{ additionalProperties: false },
);

// The diagnostics payload is already defined as a shared, redacted snapshot.
export const SavedTabsSchema = Type.Unsafe<SavedTabs>({ type: "object" });
export const UiStateSchema = Type.Unsafe<UiState>({ type: "object" });
export const ResourcePreviewResultSchema = Type.Unsafe<ResourcePreviewResult>({ type: "object" });
export const FigureAnnotationSchema = Type.Unsafe<FigureAnnotation>(
	Type.Object(
		{
			id: Type.String({ minLength: 1, maxLength: 64 }),
			x: Type.Number({ minimum: 0, maximum: 1 }),
			y: Type.Number({ minimum: 0, maximum: 1 }),
			text: Type.String({ maxLength: 2000 }),
			createdAt: Type.String({ maxLength: 64 }),
		},
		{ additionalProperties: false },
	),
);
export const ImportedAttachmentSchema = Type.Object(
	{ path: Type.String(), name: Type.String(), bytes: Type.Integer({ minimum: 0 }) },
	{ additionalProperties: false },
);
export const NullableString = Type.Union([Type.String(), Type.Null()]);
export const KnowledgeVaultConfigSchema = Type.Object(
	{
		vault: NullableString,
		enabled: Type.Boolean(),
		contactEmail: Type.Optional(NullableString),
		suggestedEmail: Type.Optional(NullableString),
		profile: Type.Optional(
			Type.Union([Type.Literal("hybrid"), Type.Literal("project"), Type.Literal("literature")]),
		),
		reviewMode: Type.Optional(Type.Union([Type.Literal("automatic"), Type.Literal("strict")])),
	},
	{ additionalProperties: false },
);

/** macOS Homebrew 壳体一键升级结果 */
export interface HomebrewUpgradeResult {
	ok: boolean;
	updated: boolean;
	needsRestart: boolean;
	message: string;
	releaseUrl?: string;
}

export const HomebrewUpgradeResultSchema = Type.Object(
	{
		ok: Type.Boolean(),
		updated: Type.Boolean(),
		needsRestart: Type.Boolean(),
		message: Type.String(),
		releaseUrl: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

export const OptionalResearchSkillSourceArgs = Type.Union([
	Type.Tuple([]),
	Type.Tuple([
		Type.Union([
			Type.Unsafe<BuiltinResearchSkillSource>(
				Type.Union(BUILTIN_RESEARCH_SKILL_SOURCE_IDS.map((id) => Type.Literal(id))),
			),
			Type.Undefined(),
		]),
	]),
]);
