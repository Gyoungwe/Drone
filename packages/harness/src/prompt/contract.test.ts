import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	ACADEMIC_ANSWER_CONTRACT,
	answerModeContract,
	renderHarnessPromptLayer,
	resolveAnswerMode,
} from "./contract.ts";

const MAIN_DELIVER_SKILL_PATH = resolve(import.meta.dirname, "../../skills/main-deliver/SKILL.md");

describe("ACADEMIC_ANSWER_CONTRACT Verdict-First conditional override", () => {
	it("places Verdict-First override ahead of the three-section academic template without breaking non-statistical synthesis", () => {
		const verdictIdx = ACADEMIC_ANSWER_CONTRACT.indexOf("Verdict-First override");
		const structureIdx = ACADEMIC_ANSWER_CONTRACT.indexOf(
			"Background and question → Methods and evidence → Conclusion",
		);
		expect(verdictIdx).toBeGreaterThan(-1);
		expect(structureIdx).toBeGreaterThan(verdictIdx);

		expect(ACADEMIC_ANSWER_CONTRACT).toContain("scientificVerdict");
		expect(ACADEMIC_ANSWER_CONTRACT).toContain("no_signal_detected");
		expect(ACADEMIC_ANSWER_CONTRACT).toContain("signal_detected");
		expect(ACADEMIC_ANSWER_CONTRACT).toContain("not_tested");
		expect(ACADEMIC_ANSWER_CONTRACT).toContain("first 15 lines");
		expect(ACADEMIC_ANSWER_CONTRACT).toContain(
			"> **SCIENTIFIC VERDICT: NO SIGNAL DETECTED / SIGNAL DETECTED / EXPLORATORY**",
		);
		expect(ACADEMIC_ANSWER_CONTRACT).toContain("independent statistical unit");
		expect(ACADEMIC_ANSWER_CONTRACT).toContain("multiple-testing correction");
		expect(ACADEMIC_ANSWER_CONTRACT).toContain("research-ledger");
	});

	it("wires the Verdict-First rule into academic answer mode for hypothesis-testing prompts", () => {
		const mode = resolveAnswerMode("检验处理组和对照组差异表达基因并记录研究假说与发现");
		expect(mode).toBe("academic");
		expect(answerModeContract(mode)).toBe(ACADEMIC_ANSWER_CONTRACT);

		const rendered = renderHarnessPromptLayer("gemini", [], mode);
		expect(rendered).toContain(
			"> **SCIENTIFIC VERDICT: NO SIGNAL DETECTED / SIGNAL DETECTED / EXPLORATORY**",
		);
		expect(rendered).toContain("Background and question → Methods and evidence → Conclusion");
	});

	it("keeps main-deliver/SKILL.md aligned on top-of-reply Verdict-First delivery and within 3 KiB", () => {
		const skill = readFileSync(MAIN_DELIVER_SKILL_PATH, "utf8");
		expect(Buffer.byteLength(skill, "utf8")).toBeLessThanOrEqual(3 * 1024);
		expect(skill).toContain("scientificVerdict");
		expect(skill).toContain("first 15 lines");
		expect(skill).toContain("NO SIGNAL DETECTED");
		expect(skill).toContain("never fabricate mechanisms");
	});
});
