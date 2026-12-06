import type { MemoryEntryView } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";
import {
	cleanMemoryMarkdownForPreview,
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
	it("serializes global and project entries into clean MEMORY.md without ref comments and round-trips without diff", () => {
		const md = serializeUnifiedMemoryDoc({
			global: [GLOBAL_ENTRY],
			project: [PROJECT_ENTRY],
			projectAvailable: true,
		});
		expect(md).toContain("# 全局记忆");
		expect(md).toContain("## 优先输出高分辨率矢量 PDF 图表");
		expect(md).toContain("# 本项目记忆");
		expect(md).toContain("## 外群固定选用 A. thaliana");
		expect(md).not.toContain("<!-- ref:");
		expect(md).not.toContain("[fact]");
		expect(md).not.toContain("[judgment]");

		const parsed = parseUnifiedMemoryDoc(md);
		expect(parsed).toHaveLength(2);
		expect(parsed[0]).toMatchObject({ layer: "global", title: GLOBAL_ENTRY.title, claimExplicit: false });
		expect(parsed[1]).toMatchObject({ layer: "project", title: PROJECT_ENTRY.title, claimExplicit: false });

		const diff = diffUnifiedMemoryDoc(md, [GLOBAL_ENTRY, PROJECT_ENTRY], { projectAvailable: true });
		expect(diff).toEqual({ edits: [], creates: [], deletes: [] });
	});

	it("strips residual ref comments and claim tags for preview while preserving fenced code blocks", () => {
		const raw = [
			"# 全局记忆",
			"",
			"## 标题 [judgment] <!-- ref:global:file:a.md -->",
			"正文",
			"```md",
			"## 示例 [fact] <!-- ref:global:file:keep.md -->",
			"```",
		].join("\n");
		const cleaned = cleanMemoryMarkdownForPreview(raw);
		expect(cleaned).toContain("## 标题\n正文");
		expect(cleaned).not.toContain("<!-- ref:global:file:a.md -->");
		expect(cleaned).toContain("## 示例 [fact] <!-- ref:global:file:keep.md -->");
	});
});

describe("unified-memory-doc diff & summary", () => {
	it("syncs clean markdown edits by title or unchanged body without ref comments", async () => {
		const edited = [
			"# 全局记忆",
			"",
			"## 优先输出高分辨率矢量 PDF 图表",
			"字体统一使用 Arial 无衬线。",
			"",
			"# 本项目记忆",
			"",
			"## 系统发育树外群规范",
			PROJECT_ENTRY.body,
		].join("\n");
		const diff = diffUnifiedMemoryDoc(edited, [GLOBAL_ENTRY, PROJECT_ENTRY], { projectAvailable: true });
		expect(diff.creates).toEqual([]);
		expect(diff.deletes).toEqual([]);
		expect(diff.edits).toEqual([
			{
				entry: GLOBAL_ENTRY,
				patch: {
					title: "优先输出高分辨率矢量 PDF 图表",
					body: "字体统一使用 Arial 无衬线。",
					claim: "fact",
				},
			},
			{
				entry: PROJECT_ENTRY,
				patch: {
					title: "系统发育树外群规范",
					body: PROJECT_ENTRY.body,
					claim: "judgment",
				},
			},
		]);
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

describe("unified-memory-doc duplicate title isolation", () => {
	it("keeps same-title entries isolated across global and project layers", () => {
		const globalShared = makeEntry({
			layer: "global",
			ref: { layer: "global", kind: "file", file: "style-g.md" },
			title: "图表规范",
			body: "全局默认 Arial 字体。",
			claim: "fact",
		});
		const projectShared = makeEntry({
			layer: "project",
			ref: { layer: "project", kind: "file", file: "style-p.md" },
			title: "图表规范",
			body: "本项目主图双栏 180mm。",
			claim: "judgment",
			reviewAs: "judgment",
		});
		const crossLayerEdited = [
			"# 全局记忆",
			"",
			"## 图表规范",
			"全局默认 Arial 字体。",
			"",
			"# 本项目记忆",
			"",
			"## 图表规范",
			"本项目主图改为 174mm。",
		].join("\n");
		const crossDiff = diffUnifiedMemoryDoc(crossLayerEdited, [globalShared, projectShared], {
			projectAvailable: true,
		});
		expect(crossDiff.creates).toEqual([]);
		expect(crossDiff.deletes).toEqual([]);
		expect(crossDiff.edits).toEqual([
			{
				entry: projectShared,
				patch: { title: "图表规范", body: "本项目主图改为 174mm。", claim: "judgment" },
			},
		]);
	});

	it("deletes the exact removed same-layer duplicate title without corrupting surviving sibling", () => {
		const dupFirst = makeEntry({
			layer: "global",
			ref: { layer: "global", kind: "file", file: "dup-1.md" },
			title: "质控标准",
			body: "线粒体比例不超过 10%。",
			claim: "fact",
		});
		const dupSecond = makeEntry({
			layer: "global",
			ref: { layer: "global", kind: "file", file: "dup-2.md" },
			title: "质控标准",
			body: "双细胞比例需低于 5%。",
			claim: "judgment",
			reviewAs: "judgment",
		});
		const afterDeleteFirst = ["# 全局记忆", "", "## 质控标准", "双细胞比例需低于 5%。"].join("\n");
		const dupDiff = diffUnifiedMemoryDoc(afterDeleteFirst, [dupFirst, dupSecond], {
			projectAvailable: false,
		});
		expect(dupDiff.edits).toEqual([]);
		expect(dupDiff.creates).toEqual([]);
		expect(dupDiff.deletes).toEqual([dupFirst]);
	});
});
