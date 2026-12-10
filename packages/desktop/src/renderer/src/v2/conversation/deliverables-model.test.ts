import type { UIMessage } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { collectDeliverableItems, groupDeliverables } from "./deliverables-model";

describe("deliverables model", () => {
	it("deduplicates delivered files, groups versions and includes completed subagent artifacts", () => {
		const messages: UIMessage[] = [
			{
				kind: "assistant",
				id: "a1",
				text: "",
				thinking: "",
				timestamp: 100,
				tools: [
					{
						key: "deliver",
						id: "deliver",
						name: "deliver_files",
						args: JSON.stringify({
							files: [
								{ path: "/work/report-v2.md", title: "Report v2" },
								{ path: "/work/report-v3.md", title: "Report v3" },
								{ path: "/work/notes.md", title: "Notes" },
							],
						}),
						output: "",
						state: "done",
						endedAt: 120,
					},
				],
			},
			{
				kind: "subagent",
				id: "subagent",
				timestamp: 200,
				runs: [
					{
						key: "run",
						agent: "reviewer",
						status: "done",
						artifactPaths: ["/work/review.md", "/work/report-v2.md"],
					},
				],
			},
		];
		const groups = groupDeliverables(collectDeliverableItems(messages));
		expect(groups.map((group) => group.title)).toEqual(["review.md", "Report", "Notes"]);
		expect(groups[1]).toMatchObject({
			latest: { file: { path: "/work/report-v3.md" }, source: "delivered", versionLabel: "v3" },
			history: [{ file: { path: "/work/report-v2.md" }, source: "delivered", versionLabel: "v2" }],
		});
		expect(groups[0]?.latest.source).toBe("subagent");
	});
});

describe("deliverables safety and ordering", () => {
	it("rejects empty and traversing subagent artifact paths and normalizes duplicates", () => {
		const messages: UIMessage[] = [
			{
				kind: "subagent",
				id: "subagent",
				timestamp: 200,
				runs: [
					{
						key: "run",
						agent: "reviewer",
						status: "done",
						artifactPaths: [
							"",
							"   ",
							"../outside.md",
							"/work/../outside.md",
							"/work/result.md",
							"/work/./result.md",
						],
					},
				],
			},
		];

		const groups = groupDeliverables(collectDeliverableItems(messages));
		expect(groups).toHaveLength(1);
		expect(groups[0]?.latest.file.path).toBe("/work/result.md");
	});

	it("sorts process artifacts by their stable completion timestamps", () => {
		const items = collectDeliverableItems(
			[],
			[],
			[
				{ path: "/work/older.md", title: "older.md", endedAt: 100 },
				{ path: "/work/newer.md", title: "newer.md", endedAt: 200 },
			],
		);
		expect(items.map((item) => item.file.path)).toEqual(["/work/newer.md", "/work/older.md"]);
	});
});
