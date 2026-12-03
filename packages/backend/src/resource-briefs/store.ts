import { RESOURCE_BRIEF_MAX } from "@drone/shared";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { JsonStore, JsonStoreCorruptedError } from "../json-store";

export const RESOURCE_BRIEFS_FILE = "drone-resource-briefs.json";

const EntrySchema = Type.Object(
	{
		zh: Type.String({ minLength: 1, maxLength: RESOURCE_BRIEF_MAX }),
		source: Type.Union([Type.Literal("model"), Type.Literal("user")]),
		/** 生成时原始说明的摘要；用户写的为空串（不随原文过期）。 */
		fingerprint: Type.String({ maxLength: 64 }),
		updatedAt: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type BriefEntry = Static<typeof EntrySchema>;

const FileSchema = Type.Object(
	{ v: Type.Literal(1), briefs: Type.Record(Type.String(), EntrySchema) },
	{ additionalProperties: false },
);
type BriefFile = Static<typeof FileSchema>;

const empty = (): BriefFile => ({ v: 1, briefs: {} });

/** 返回 undefined = 删掉这条；返回原条目 = 不改。 */
export type BriefChange = (current: BriefEntry | undefined) => BriefEntry | undefined;

/**
 * <agentDir>/drone/drone-resource-briefs.json：键 → 简介。文件损坏或结构不对一律报错（读与写都不回退成空表，
 * 免得把已有简介整份覆盖掉）；每次写完回读核对。
 */
export function createResourceBriefStore(path: string) {
	const json = new JsonStore<BriefFile>({ path, storageId: "agent-resource-briefs", defaultValue: empty });
	const checked = (value: unknown): BriefFile => {
		if (!Check(FileSchema, value))
			throw new JsonStoreCorruptedError(path, new Error("resource brief file has an invalid shape"));
		return value;
	};
	const read = (): BriefFile => checked(json.readStrictSync());

	async function change(key: string, apply: BriefChange): Promise<BriefEntry | undefined> {
		let expected: BriefEntry | undefined;
		await json.update((draft) => {
			const file = checked(draft);
			expected = apply(file.briefs[key]);
			if (expected) file.briefs[key] = expected;
			else delete file.briefs[key];
			return file;
		});
		const stored = read().briefs[key];
		if (JSON.stringify(stored) !== JSON.stringify(expected))
			throw new Error(`Resource brief ${key} did not read back as written`);
		return stored;
	}

	return { read: () => read().briefs, change };
}

export type ResourceBriefStore = ReturnType<typeof createResourceBriefStore>;
