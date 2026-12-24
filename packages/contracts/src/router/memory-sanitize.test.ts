import { describe, expect, it } from "vitest";
import { MEMORY_SANITIZED_FALLBACK, sanitizeMemoryText } from "./memory-sanitize.ts";

describe("P2-2: sanitizeMemoryText", () => {
	it("strips [task_failure_context: ...] and [task_progress_context: ...] with nested JSON while keeping conclusions", () => {
		const raw = [
			"研究结论：使用 Okabe-Ito 配色并保持 600 DPI 导出。",
			'[task_failure_context: host observations {"exitCode": 1, "errors": ["ModuleNotFoundError", "scanpy"]}]',
			'[task_progress_context: {"step": 2, "status": "retrying"}]',
			"改稿时保留原文占位符。",
		].join("\n");
		expect(sanitizeMemoryText(raw)).toBe(
			"研究结论：使用 Okabe-Ito 配色并保持 600 DPI 导出。\n改稿时保留原文占位符。",
		);
	});

	it("strips raw shell command lines and inline cd && commands with local paths", () => {
		const raw = [
			'cd "/Users/alice/Documents/旌蛉文章" && python3 scripts/plot_fig1.py --dpi 600',
			'bash -lc "conda activate scvi && python3 run.py"',
			"$ Rscript /tmp/run_deseq2.R",
			"绘图脚本统一导出 PDF + 600 DPI PNG。",
			'参考命令 `cd "/Users/alice/proj" && python3 run.py` 已验证。',
		].join("\n");
		expect(sanitizeMemoryText(raw)).toBe("绘图脚本统一导出 PDF + 600 DPI PNG。\n参考命令  已验证。");
	});

	it("never alters user-edited memories (editedByUser: true)", () => {
		const raw = 'cd "/Users/alice/proj" && python3 run.py\n[task_failure_context: {"code": 1}]';
		expect(sanitizeMemoryText(raw, { editedByUser: true })).toBe(raw);
	});

	it("returns fallback (or empty string) when all content is stripped noise", () => {
		const raw = [
			'cd "/Users/alice/Documents/旌蛉文章" && python3 plot.py',
			'[task_failure_context: host observations {"stderr": "boom"}]',
		].join("\n");
		expect(sanitizeMemoryText(raw)).toBe("");
		expect(sanitizeMemoryText(raw, { fallback: MEMORY_SANITIZED_FALLBACK })).toBe(MEMORY_SANITIZED_FALLBACK);
	});
});
