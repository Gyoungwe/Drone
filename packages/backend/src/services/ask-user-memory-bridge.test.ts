import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createAskUserAutoApplyDeps, overlapsLockedText } from "./ask-user-memory-bridge";
import { listMemoryConflicts } from "./memory-conflicts-store";
import { MemorySyncBus, routeAskUserMemoryProposal } from "./memory-sync-bus";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("P0-2: detects single domain terms (DESeq2/hg38), mixed CN/EN, and CJK rules with 中/上/下/一/用/改 without false positives", () => {
	const lockedRule = "所有图表导出默认使用 Colorblind-safe Okabe-Ito 配色，严禁使用红绿彩虹色";
	expect(overlapsLockedText("改用红绿彩虹色做图表配色，不用 Okabe-Ito", lockedRule)).toBe(true);
	expect(overlapsLockedText("图表配色改用 Viridis 替代默认色板", lockedRule)).toBe(true);
	expect(overlapsLockedText("代码缩进统一使用 2 个空格", lockedRule)).toBe(false);
	expect(overlapsLockedText("回复使用中文", "代码缩进用 2 空格")).toBe(false);

	// Single distinctive domain terms must trigger L3 conflict
	expect(overlapsLockedText("差异分析改用 edgeR 替代 DESeq2", "RNA-seq 默认使用 DESeq2")).toBe(true);
	expect(overlapsLockedText("参考基因组切换到 hg38", "本项目锁定参考基因组 hg38")).toBe(true);
	// CJK rules containing 中/上/下/一/用/改 must not lose semantic characters
	expect(overlapsLockedText("改用英文回复，不用中文输出", "所有回答默认中文输出")).toBe(true);
	expect(overlapsLockedText("上下游分析改为独立脚本", "上下游分析统一封装在 Snakefile")).toBe(true);
	expect(overlapsLockedText("改为一行写多条规则", "一行只写一条铁律")).toBe(true);
});

it("delegates to pi-core overlapsLockedRuleText and routes locked-rule conflicts to memory-conflicts.json", async () => {
	const root = mkdtempSync(join(tmpdir(), "ask-bridge-p02-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const overlapsLockedRuleText = vi.fn((a: string, b: string) => overlapsLockedText(a, b));
	const saveMemoryAsUser = vi.fn(() => ({ file: "should-not-write.md", revisionId: 1 }));
	const syncBus = new MemorySyncBus();
	const autoApply = createAskUserAutoApplyDeps({
		agentDir,
		syncBus,
		piCore: {
			lib: async () =>
				({
					overlapsLockedRuleText,
					readCoreProfile: () => ({
						items: [
							{
								id: "cp_deadbeef",
								locked: true,
								category: "bio",
								origin: "user_manual",
								updatedAt: "2026-12-27",
								text: "RNA-seq 差异表达统一使用 DESeq2 与 hg38，中文输出",
							},
						],
					}),
					listMemories: () => ({ entries: [] }),
					saveMemoryAsUser,
				}) as never,
		},
	});

	const result = await routeAskUserMemoryProposal(
		{
			traceId: "tr-deseq2-1",
			suggestedTitle: "差异表达工具",
			suggestedContent: "改用 edgeR 替代 DESeq2",
			sourceSessionId: "sess-p02",
			suggestedType: "feedback",
			suggestedLayer: "global",
		},
		{ autoApply, emitProposal: vi.fn() },
	);

	expect(result.route).toBe("conflict");
	expect(result.reason).toBe("touches_locked_rule");
	expect(overlapsLockedRuleText).toHaveBeenCalledTimes(1);
	expect(saveMemoryAsUser).not.toHaveBeenCalled();

	const conflicts = listMemoryConflicts(agentDir);
	expect(conflicts).toHaveLength(1);
	expect(conflicts[0]).toMatchObject({
		layer: "core_profile",
		reason: "touches_locked_rule",
		existingId: "cp_deadbeef",
		existingFile: "core-profile.md",
		existingLocked: true,
		candidateOrigin: "ask_user",
		candidateMeta: expect.objectContaining({ category: "bio" }),
	});
	expect(conflicts[0]?.projectCwd).toBeUndefined();
});

it("fails closed with SERVICE_UNAVAILABLE when pi-core library cannot be loaded", async () => {
	const root = mkdtempSync(join(tmpdir(), "ask-bridge-failclosed-"));
	tempDirs.push(root);
	const autoApply = createAskUserAutoApplyDeps({
		agentDir: join(root, "agent"),
		piCore: { lib: async () => Promise.reject(new Error("pi-core missing")) },
	});
	await expect(
		routeAskUserMemoryProposal(
			{
				traceId: "tr-fc-1",
				suggestedTitle: "Font",
				suggestedContent: "Arial 8pt",
				sourceSessionId: "sess-fc",
				suggestedType: "feedback",
				suggestedLayer: "global",
			},
			{ autoApply, emitProposal: vi.fn() },
		),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
});
