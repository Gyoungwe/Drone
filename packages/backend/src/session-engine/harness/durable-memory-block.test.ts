import { describe, expect, it } from "vitest";
import type { PiCoreEntry, PiCoreLibrary, PiCoreSource } from "../../extensions/pi-core-library";
import {
	loadDurableMemoryBlock,
	readableLayersFromAccess,
	renderDurableMemoryBlock,
} from "./durable-memory-block";
import { estimateTokens } from "./memory";

const SAMPLE_ENTRIES: { project: PiCoreEntry[]; global: PiCoreEntry[] } = {
	project: [
		{
			file: "outgroup.md",
			name: "外群固定选用 A. thaliana",
			description: "",
			type: "project",
			body: "系统发育树统一以 A. thaliana 作根 <private>秘密</private> key sk-abcdefghijklmnop123",
			author: "user",
			claim: "judgment",
			externallyModified: false,
			hash: "h1",
		},
		{
			file: "other-bot.md",
			name: "其他 bot 私有结论",
			description: "",
			type: "project",
			body: "不应对 literature 可见",
			author: "bot:analysis",
			claim: "fact",
			externallyModified: false,
			hash: "h2",
		},
	],
	global: [
		{
			file: "pdf.md",
			name: "优先输出矢量 PDF",
			description: "",
			type: "user",
			body: "主图默认导出 PDF + 600 DPI PNG",
			author: null,
			claim: "fact",
			externallyModified: false,
			hash: "h3",
		},
	],
};

function fakePiCore(byLayer: { project?: PiCoreEntry[]; global?: PiCoreEntry[] }): PiCoreSource {
	const lib: Pick<PiCoreLibrary, "listMemories" | "memoryHistory"> = {
		listMemories: (loc) => ({ entries: (loc.layer === "project" ? byLayer.project : byLayer.global) ?? [] }),
		memoryHistory: () => ({ revisions: [] }),
	};
	return { lib: async () => lib as PiCoreLibrary };
}

describe("durable memory bulk block", () => {
	it("loads full bodies across allowed layers, filters bot authorship, and redacts private/secrets", async () => {
		const piCore = fakePiCore(SAMPLE_ENTRIES);
		const res = await loadDurableMemoryBlock({
			piCore,
			cwd: "/tmp/proj",
			allowedLayers: readableLayersFromAccess({ project: "read", global: "readwrite" }),
			botId: "literature",
		});
		expect(res.count).toBe(2);
		expect(res.text).toContain("# 长期记忆（已完整加载，直接使用，无需再逐条调用工具读取）");
		expect(res.text).toContain("## 本项目记忆");
		expect(res.text).toContain(
			"- **外群固定选用 A. thaliana** [judgment]：系统发育树统一以 A. thaliana 作根",
		);
		expect(res.text).not.toContain("秘密");
		expect(res.text).not.toContain("sk-abcdefghijklmnop123");
		expect(res.text).not.toContain("其他 bot 私有结论");
		expect(res.text).toContain("## 全局记忆");
		expect(res.text).toContain("- **优先输出矢量 PDF** [fact]：主图默认导出 PDF + 600 DPI PNG");

		const onlyGlobal = await loadDurableMemoryBlock({
			piCore,
			cwd: "/tmp/proj",
			allowedLayers: readableLayersFromAccess({ project: "off", global: "read" }),
			botId: "literature",
		});
		expect(onlyGlobal.count).toBe(1);
		expect(onlyGlobal.text).not.toContain("## 本项目记忆");
		expect(onlyGlobal.text).toContain("优先输出矢量 PDF");
	});

	it("respects the durable memory token budget", () => {
		const items = Array.from({ length: 40 }, (_, i) => ({
			layer: "global" as const,
			title: `记忆条目 ${i}`,
			body: "这是一段详细的长期记忆正文，用于验证预算截断逻辑不会超过上限。".repeat(4),
			claim: "fact" as const,
			updatedAt: 100 - i,
		}));
		const out = renderDurableMemoryBlock(items, 500);
		expect(out.count).toBeGreaterThan(0);
		expect(out.count).toBeLessThan(40);
		expect(estimateTokens(out.text)).toBeLessThanOrEqual(500);

		const hugeCjk = renderDurableMemoryBlock(
			[
				{
					layer: "project",
					title: "超长中文单条记忆",
					body: "中文单字按一个词元估算，截断后也绝对不能突破预算上限。".repeat(120),
					claim: "fact",
					updatedAt: 100,
				},
			],
			500,
		);
		expect(hugeCjk.count).toBe(1);
		expect(estimateTokens(hugeCjk.text)).toBeLessThanOrEqual(500);
	});
});

describe("durable memory ordering", () => {
	it("orders memories by latest revision timestamp regardless of revision array order", async () => {
		const entries: PiCoreEntry[] = [
			{
				file: "older.md",
				name: "较早条目",
				description: "",
				type: "project",
				body: "较早正文",
				author: "user",
				claim: "fact",
				externallyModified: false,
				hash: "h1",
			},
			{
				file: "newer.md",
				name: "较新条目",
				description: "",
				type: "project",
				body: "较新正文",
				author: "user",
				claim: "fact",
				externallyModified: false,
				hash: "h2",
			},
		];
		const lib: Pick<PiCoreLibrary, "listMemories" | "memoryHistory"> = {
			listMemories: (loc) => ({ entries: loc.layer === "global" ? entries : [] }),
			memoryHistory: () => ({
				revisions: [
					{
						id: 3,
						at: "2026-12-06T03:00:00Z",
						actor: "user",
						action: "save",
						file: "newer.md",
						before: "a",
						afterHash: "h2",
					},
					{
						id: 2,
						at: "2026-12-05T03:00:00Z",
						actor: "user",
						action: "save",
						file: "older.md",
						before: null,
						afterHash: "h1",
					},
					{
						id: 1,
						at: "2026-12-01T03:00:00Z",
						actor: "user",
						action: "save",
						file: "newer.md",
						before: null,
						afterHash: "h0",
					},
				],
			}),
		};
		const res = await loadDurableMemoryBlock({
			piCore: { lib: async () => lib as PiCoreLibrary },
			cwd: null,
			allowedLayers: ["global"],
			botId: "main",
		});
		expect(res.text.indexOf("较新条目")).toBeLessThan(res.text.indexOf("较早条目"));
	});
});
