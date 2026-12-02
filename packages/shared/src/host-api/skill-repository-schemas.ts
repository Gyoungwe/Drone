import { Type } from "typebox";
import type {
	SkillRepositoryAddInput,
	SkillRepositoryCheckResult,
	SkillRepositoryRecord,
	SkillRepositoryUpdateResult,
	SkillUrlPreview,
} from "../skill-repository";

/** Wire schemas for the app domain's Skill repository methods (kept apart to hold app.ts under 400 lines). */
const SkillRepositoryKindSchema = Type.Union([
	Type.Literal("git"),
	Type.Literal("local"),
	Type.Literal("url"),
]);
const Sha256Schema = Type.String({ pattern: "^[0-9a-f]{64}$" });
export const SkillUrlPreviewSchema = Type.Unsafe<SkillUrlPreview>(
	Type.Object(
		{
			url: Type.String({ minLength: 1 }),
			finalUrl: Type.String({ minLength: 1 }),
			sha256: Sha256Schema,
			bytes: Type.Integer({ minimum: 0 }),
			name: Type.String({ minLength: 1, maxLength: 64 }),
			description: Type.String({ minLength: 1, maxLength: 4096 }),
		},
		{ additionalProperties: false },
	),
);
export const SkillRepositoryAddInputSchema = Type.Unsafe<SkillRepositoryAddInput>(
	Type.Object(
		{
			kind: SkillRepositoryKindSchema,
			source: Type.String({ minLength: 1, maxLength: 4096 }),
			ref: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
			subpath: Type.Optional(Type.String({ maxLength: 1024 })),
			license: Type.String({ minLength: 1, maxLength: 256 }),
			licenseEvidence: Type.Optional(Type.String({ maxLength: 4096 })),
			name: Type.Optional(Type.String({ maxLength: 256 })),
			sha256: Type.Optional(Sha256Schema),
		},
		{ additionalProperties: false },
	),
);
export const SkillRepositoryRecordSchema = Type.Unsafe<SkillRepositoryRecord>(
	Type.Object(
		{
			id: Type.String({ minLength: 1, maxLength: 64 }),
			name: Type.String({ minLength: 1, maxLength: 256 }),
			kind: SkillRepositoryKindSchema,
			source: Type.String({ minLength: 1, maxLength: 4096 }),
			ref: Type.Optional(Type.String({ maxLength: 256 })),
			subpath: Type.Optional(Type.String({ maxLength: 1024 })),
			license: Type.String({ minLength: 1, maxLength: 256 }),
			licenseEvidence: Type.Optional(Type.String({ maxLength: 4096 })),
			status: Type.Union([Type.Literal("ready"), Type.Literal("update-available"), Type.Literal("error")]),
			skillCount: Type.Integer({ minimum: 0, maximum: 1000 }),
			lastCheckedAt: Type.Optional(Type.String({ maxLength: 64 })),
			lastAppliedAt: Type.Optional(Type.String({ maxLength: 64 })),
			lastError: Type.Optional(Type.String({ maxLength: 2000 })),
			updateAvailable: Type.Optional(Type.Boolean()),
			sha256: Type.Optional(Sha256Schema),
		},
		{ additionalProperties: false },
	),
);
export const SkillRepositoryListSchema = Type.Array(SkillRepositoryRecordSchema, { maxItems: 100 });
export const SkillRepositoryCheckResultSchema = Type.Unsafe<SkillRepositoryCheckResult>(
	Type.Object(
		{
			repository: SkillRepositoryRecordSchema,
			changedFiles: Type.Array(Type.String({ maxLength: 1024 }), { maxItems: 1000 }),
		},
		{ additionalProperties: false },
	),
);
export const SkillRepositoryUpdateResultSchema = Type.Unsafe<SkillRepositoryUpdateResult>(
	Type.Object(
		{
			repository: SkillRepositoryRecordSchema,
			changedFiles: Type.Array(Type.String({ maxLength: 1024 }), { maxItems: 1000 }),
			restartedRequired: Type.Literal(true),
		},
		{ additionalProperties: false },
	),
);

/** Host API contract for application metadata and diagnostics. */
