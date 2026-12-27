import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAskUserAutoApplyDeps, overlapsLockedText } from "./ask-user-memory-bridge";
import { listMemoryConflicts } from "./memory-conflicts-store";
import { upsertCoreProfileFallback } from "./memory-fallback-fs";
import { MemorySyncBus, routeAskUserMemoryProposal } from "./memory-sync-bus";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("P2-A: ask-user-memory-bridge locked rule overlap detection", () => {
	it("detects natural-language paraphrases & polarity reversals against locked rules without false positives", () => {
		const lockedRule = "所有图表导出默认使用 Colorblind-safe Okabe-Ito 配色，严禁使用红绿彩虹色";
		const paraphrasedConflict = "改用红绿彩虹色做图表配色，不用 Okabe-Ito";
		expect(overlapsLockedText(paraphrasedConflict, lockedRule)).toBe(true);

		const topicSwitchConflict = "图表配色改用 Viridis 替代默认色板";
		expect(overlapsLockedText(topicSwitchConflict, lockedRule)).toBe(true);

		const unrelatedRule = "代码缩进统一使用 2 个空格";
		expect(overlapsLockedText(unrelatedRule, lockedRule)).toBe(false);
		expect(overlapsLockedText("回复使用中文", "代码缩进用 2 空格")).toBe(false);
	});

	it("routes paraphrased locked-rule conflict to memory-conflicts.json instead of auto-applying", async () => {
		const root = mkdtempSync(join(tmpdir(), "ask-bridge-p2a-"));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const globalMemDir = join(agentDir, "pi-core", "memory");
		mkdirSync(globalMemDir, { recursive: true });

		const saved = upsertCoreProfileFallback(globalMemDir, "global", {
			category: "style",
			text: "所有图表导出默认使用 Colorblind-safe Okabe-Ito 配色，严禁使用红绿彩虹色",
			locked: true,
		});

		const saveMemoryAsUser = vi.fn(() => ({ file: "should-not-write.md", revisionId: 1 }));
		const syncBus = new MemorySyncBus();
		const autoApply = createAskUserAutoApplyDeps({
			agentDir,
			syncBus,
			piCore: {
				lib: async () =>
					({
						listMemories: () => ({ entries: [] }),
						saveMemoryAsUser,
					}) as never,
			},
		});

		const result = await routeAskUserMemoryProposal(
			{
				traceId: "tr-paraphrase-1",
				suggestedTitle: "图表配色偏好",
				suggestedContent: "改用红绿彩虹色做图表配色，不用 Okabe-Ito",
				sourceSessionId: "sess-p2a",
				suggestedType: "feedback",
				suggestedLayer: "global",
			},
			{ autoApply, emitProposal: vi.fn() },
		);

		expect(result.route).toBe("conflict");
		expect(result.reason).toBe("touches_locked_rule");
		expect(saveMemoryAsUser).not.toHaveBeenCalled();

		const conflicts = listMemoryConflicts(agentDir);
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0]).toMatchObject({
			reason: "touches_locked_rule",
			existingId: saved.item.id,
			existingLocked: true,
			candidateOrigin: "ask_user",
		});
	});
});
