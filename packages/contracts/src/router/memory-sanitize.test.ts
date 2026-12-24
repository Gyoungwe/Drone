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
		expect(sanitizeMemoryText(raw)).toBe("绘图脚本统一导出 PDF + 600 DPI PNG。\n参考命令 已验证。");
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

describe("P2-2 / Carbon R1: sanitizeMemoryText edge cases & ReDoS", () => {
	it("handles nested JSON with escaped quotes/brackets, consecutive tags, unclosed quotes/tags, and multiline shell continuations", () => {
		const nested = [
			"核心结论A。",
			'[task_failure_context: {"a":{"b":"x\\"y]z"},"c":[1,2]}][task_progress_context: {"step":3}]',
			'cd "/Users/alice/proj" && \\',
			"  python3 scripts/plot.py \\",
			"  --input /tmp/data.csv",
			"核心结论B。",
		].join("\n");
		expect(sanitizeMemoryText(nested)).toBe("核心结论A。\n核心结论B。");

		const unclosedQuote = '重要结论A。\n[task_failure_context: err "unterminated]\n重要结论B。';
		expect(sanitizeMemoryText(unclosedQuote)).toBe("重要结论A。\n重要结论B。");

		const truncatedTag = '[task_failure_context: {"msg": "truncated\n\n重要结论C：必须保留。';
		expect(sanitizeMemoryText(truncatedTag)).toBe("重要结论C：必须保留。");
	});

	it("Carbon R1: preserves single-newline prose, bare inline shell suffix, and strips control/ANSI/CR shell bypasses", () => {
		const singleNlTruncated =
			'研究结论A。\n[task_failure_context: {"msg": "truncated single newline\n研究结论B：单换行重要结论。\n研究结论C：必须保留。';
		expect(sanitizeMemoryText(singleNlTruncated)).toBe(
			"研究结论A。\n研究结论B：单换行重要结论。\n研究结论C：必须保留。",
		);

		const bareInline = "在 cd /tmp/proj && python3 run.py 失败后，核心结论：必须保留 600 DPI 导出。";
		expect(sanitizeMemoryText(bareInline)).toBe("在 失败后，核心结论：必须保留 600 DPI 导出。");

		const controlAndAnsi =
			'\u0000cd "/Users/alice/proj" && python3 leak.py\n\u001b[32m$ Rscript /tmp/run.R\u001b[0m\n正常结论。';
		expect(sanitizeMemoryText(controlAndAnsi)).toBe("正常结论。");

		const bareCr = "正常结论A\rpython3 /Users/alice/proj/leak.py --secret";
		expect(sanitizeMemoryText(bareCr)).toBe("正常结论A");
	});

	it("stays strictly linear (anti-ReDoS) on 100KB adversarial inputs", () => {
		const adversarialInputs = [
			"[task_failure_context: ".repeat(4_500),
			"[task_failure_context: x\n\n".repeat(4_500),
			`[task_failure_context: ${"{".repeat(50_000)}${"a".repeat(50_000)}`,
			`[task_failure_context: ${"[".repeat(100_000)}`,
			`cd ${" ".repeat(100_000)}/tmp`,
			`export A=1 ${"B=2 ".repeat(25_000)}foo`,
		];
		const t0 = performance.now();
		for (const input of adversarialInputs) {
			sanitizeMemoryText(input);
		}
		expect(performance.now() - t0).toBeLessThan(200);
	});
});
