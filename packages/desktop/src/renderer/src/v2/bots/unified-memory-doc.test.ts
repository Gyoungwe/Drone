import type { MemoryEntryView } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";
import {
	diffUnifiedMemoryDoc,
	parseUnifiedMemoryDoc,
	serializeUnifiedMemoryDoc,
	syncUnifiedMemoryDoc,
	unifiedMemorySummary,
} from "./unified-memory-doc";

function makeEntry(overrides: Partial<MemoryEntryView> & { title: string; body: string }): MemoryEntryView {
	const layer = overrides.layer ?? "global";
	const file = overrides.ref?.kind === "file" ? overrides.ref.file : "entry.md";
	return {
		ref: overrides.ref ?? { layer, kind: "file", file },
		layer,
		kind: "file",
		description: "",
		type: "project",
		author: "user",
		authorKind: "user",
		claim: "fact",
		legacy: false,
		reviewAs: "fact",
		externallyModified: false,
		userEdited: false,
		...overrides,
	};
}

const GLOBAL_ENTRY = makeEntry({
	layer: "global",
	ref: { layer: "global", kind: "file", file: "pdf.md" },
	title: "优先输出高分辨率矢量 PDF 图表",
	body: "所有主图默认导出 PDF + 600 DPI PNG。",
	claim: "fact",
});

const PROJECT_ENTRY = makeEntry({
	layer: "project",
	ref: { layer: "project", kind: "file", file: "outgroup.md" },
	title: "外群固定选用 A. thaliana",
	body: "系统发育树统一以 A. thaliana 作根。\n并跑 1000 次 UFBoot。",
	claim: "judgment",
	reviewAs: "judgment",
});

describe("unified-memory-doc serialize & parse", () => {
	it("serializes global and project entries into one structured MEMORY.md and round-trips without diff", () => {
		const md = serializeUnifiedMemoryDoc({
			global: [GLOBAL_ENTRY],
			project: [PROJECT_ENTRY],
			projectAvailable: true,
		});
		expect(md).toContain("# 全局记忆");
		expect(md).toContain("## 优先输出高分辨率矢量 PDF 图表 [fact] <!-- ref:global:file:pdf.md -->");
		expect(md).toContain("# 本项目记忆");
		expect(md).toContain("## 外群固定选用 A. thaliana [judgment] <!-- ref:project:file:outgroup.md -->");

		const parsed = parseUnifiedMemoryDoc(md);
		expect(parsed).toHaveLength(2);
		expect(parsed[0]).toMatchObject({ layer: "global", title: GLOBAL_ENTRY.title, claim: "fact" });
		expect(parsed[1]).toMatchObject({ layer: "project", title: PROJECT_ENTRY.title, claim: "judgment" });

		const diff = diffUnifiedMemoryDoc(md, [GLOBAL_ENTRY, PROJECT_ENTRY], { projectAvailable: true });
		expect(diff).toEqual({ edits: [], creates: [], deletes: [] });
	});

	it("builds a concise two-entry summary for the middle card", () => {
		const summary = unifiedMemorySummary([PROJECT_ENTRY, GLOBAL_ENTRY]);
		expect(summary).toContain("外群固定选用 A. thaliana");
		expect(summary).toContain("优先输出高分辨率矢量 PDF 图表");
	});
});

describe("unified-memory-doc sync", () => {
	it("syncs edits, creates, and deletes back to underlying storage", async () => {
		const edited = [
			"# 全局记忆",
			"",
			"## 优先输出矢量 PDF 图表 [judgment] <!-- ref:global:file:pdf.md -->",
			"字体统一使用 Arial 无衬线。",
			"",
			"## 新增全局绘图规范",
			"图例字号不小于 7pt。",
			"",
			"# 本项目记忆",
			"",
			"## 新增项目质控阈值 [fact]",
			"线粒体比例阈值设为 10%。",
		].join("\n");

		const edit = vi.fn(async () => undefined);
		const create = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);

		const res = await syncUnifiedMemoryDoc(
			edited,
			[GLOBAL_ENTRY, PROJECT_ENTRY],
			{ edit, create, remove },
			{ projectAvailable: true },
		);

		expect(res).toEqual({ edited: 1, created: 2, deleted: 1, cancelled: false });
		expect(edit).toHaveBeenCalledWith(GLOBAL_ENTRY, {
			title: "优先输出矢量 PDF 图表",
			body: "字体统一使用 Arial 无衬线。",
			claim: "judgment",
		});
		expect(create).toHaveBeenNthCalledWith(1, {
			layer: "global",
			kind: "file",
			type: "project",
			title: "新增全局绘图规范",
			body: "图例字号不小于 7pt。",
			claim: "fact",
		});
		expect(create).toHaveBeenNthCalledWith(2, {
			layer: "project",
			kind: "file",
			type: "project",
			title: "新增项目质控阈值",
			body: "线粒体比例阈值设为 10%。",
			claim: "fact",
		});
		expect(remove).toHaveBeenCalledWith(PROJECT_ENTRY);
	});

	it("cancels sync when delete confirmation is rejected", async () => {
		const edit = vi.fn(async () => undefined);
		const create = vi.fn(async () => undefined);
		const remove = vi.fn(async () => undefined);

		const res = await syncUnifiedMemoryDoc(
			"# 全局记忆\n",
			[GLOBAL_ENTRY],
			{ edit, create, remove },
			{ projectAvailable: false, confirmDelete: async () => false },
		);
		expect(res).toEqual({ edited: 0, created: 0, deleted: 0, cancelled: true });
		expect(remove).not.toHaveBeenCalled();
	});
});

describe("unified-memory-doc fenced code blocks and edge cases", () => {
	it("preserves # and ## headings inside fenced code blocks, handles duplicate titles, and avoids silent deletion when title is blanked", () => {
		const codeEntry = makeEntry({
			layer: "global",
			ref: { layer: "global", kind: "file", file: "script.md" },
			title: "差异表达命令模板",
			body: "```bash\n# 全局注释\n## Step 1\nRscript run_deseq2.R\n```",
			claim: "fact",
		});
		const md = serializeUnifiedMemoryDoc({
			global: [codeEntry, GLOBAL_ENTRY],
			project: [],
			projectAvailable: false,
		});
		expect(diffUnifiedMemoryDoc(md, [codeEntry, GLOBAL_ENTRY], { projectAvailable: false })).toEqual({
			edits: [],
			creates: [],
			deletes: [],
		});

		const withSameTitleAndBlankedRef = [
			"# 全局记忆",
			"",
			"## [fact] <!-- ref:global:file:pdf.md -->",
			GLOBAL_ENTRY.body,
			"",
			"## 差异表达命令模板 [fact] <!-- ref:global:file:script.md -->",
			codeEntry.body,
			"",
			"## 差异表达命令模板",
			"新增同名补充规则。",
		].join("\n");
		const diff = diffUnifiedMemoryDoc(withSameTitleAndBlankedRef, [codeEntry, GLOBAL_ENTRY], {
			projectAvailable: false,
		});
		expect(diff.deletes).toEqual([]);
		expect(diff.edits).toEqual([]);
		expect(diff.creates).toEqual([
			{
				layer: "global",
				kind: "file",
				type: "project",
				title: "差异表达命令模板",
				body: "新增同名补充规则。",
				claim: "fact",
			},
		]);
	});
});
