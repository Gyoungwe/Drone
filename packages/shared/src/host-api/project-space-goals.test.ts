import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
	PROJECT_GOAL_MAX,
	PROJECT_ITEM_DONE_MEANS_MAX,
	PROJECT_ITEM_NOTES_MAX,
	PROJECT_ITEM_TITLE_MAX,
	PROJECT_ITEMS_MAX,
	ProjectItemStatusSchema,
	ProjectMetaPatchSchema,
	ProjectMetaSchema,
	type ProjectSpaceItem,
	ProjectSpaceItemSchema,
} from "./project-space";

const makeItem = (overrides: Partial<ProjectSpaceItem> = {}): ProjectSpaceItem => ({
	id: "item-1",
	title: "完成单细胞聚类注释",
	status: "todo",
	updatedAt: 1_700_000_000_000,
	...overrides,
});

describe("ProjectSpace goals & items schemas", () => {
	it("accepts legacy metadata without goal or items", () => {
		expect(Check(ProjectMetaSchema, {})).toBe(true);
		expect(
			Check(ProjectMetaSchema, {
				description: "纤维化微环境分析",
				stage: "数据分析",
				defaultHost: "hpc-1",
				botIds: ["scout"],
			}),
		).toBe(true);
	});

	it("validates goal and items with boundary lengths", () => {
		expect(
			Check(ProjectMetaSchema, {
				goal: "a".repeat(PROJECT_GOAL_MAX),
				items: [
					makeItem({
						id: "A_b-123",
						title: "t".repeat(PROJECT_ITEM_TITLE_MAX),
						status: "in_progress",
						doneMeans: "d".repeat(PROJECT_ITEM_DONE_MEANS_MAX),
						notes: "n".repeat(PROJECT_ITEM_NOTES_MAX),
					}),
				],
			}),
		).toBe(true);

		expect(Check(ProjectMetaSchema, { goal: "" })).toBe(false);
		expect(Check(ProjectMetaSchema, { goal: "a".repeat(PROJECT_GOAL_MAX + 1) })).toBe(false);
		expect(Check(ProjectMetaSchema, { items: [] })).toBe(false);
		expect(
			Check(ProjectMetaSchema, {
				items: Array.from({ length: PROJECT_ITEMS_MAX + 1 }, (_, i) => makeItem({ id: `item-${i}` })),
			}),
		).toBe(false);
	});

	it("rejects invalid item fields and extra properties", () => {
		expect(Check(ProjectItemStatusSchema, "todo")).toBe(true);
		expect(Check(ProjectItemStatusSchema, "in_progress")).toBe(true);
		expect(Check(ProjectItemStatusSchema, "done")).toBe(true);
		expect(Check(ProjectItemStatusSchema, "waiting")).toBe(false);

		expect(Check(ProjectSpaceItemSchema, makeItem({ id: "bad id!" }))).toBe(false);
		expect(Check(ProjectSpaceItemSchema, makeItem({ id: "" }))).toBe(false);
		expect(Check(ProjectSpaceItemSchema, makeItem({ title: "" }))).toBe(false);
		expect(Check(ProjectSpaceItemSchema, makeItem({ title: "t".repeat(PROJECT_ITEM_TITLE_MAX + 1) }))).toBe(
			false,
		);
		expect(
			Check(ProjectSpaceItemSchema, makeItem({ doneMeans: "d".repeat(PROJECT_ITEM_DONE_MEANS_MAX + 1) })),
		).toBe(false);
		expect(Check(ProjectSpaceItemSchema, makeItem({ notes: "n".repeat(PROJECT_ITEM_NOTES_MAX + 1) }))).toBe(
			false,
		);
		expect(Check(ProjectSpaceItemSchema, makeItem({ updatedAt: -1 }))).toBe(false);
		expect(Check(ProjectSpaceItemSchema, makeItem({ updatedAt: 1.5 }))).toBe(false);
		expect(Check(ProjectSpaceItemSchema, { ...makeItem(), extra: true })).toBe(false);
	});

	it("supports empty string / empty array clearing semantics in ProjectMetaPatchSchema", () => {
		expect(Check(ProjectMetaPatchSchema, { goal: "" })).toBe(true);
		expect(Check(ProjectMetaPatchSchema, { items: [] })).toBe(true);
		expect(Check(ProjectMetaPatchSchema, { goal: "新阶段目标", items: [makeItem()] })).toBe(true);
		expect(Check(ProjectMetaPatchSchema, { goal: "a".repeat(PROJECT_GOAL_MAX + 1) })).toBe(false);
		expect(
			Check(ProjectMetaPatchSchema, {
				items: Array.from({ length: PROJECT_ITEMS_MAX + 1 }, (_, i) => makeItem({ id: `item-${i}` })),
			}),
		).toBe(false);
	});
});
