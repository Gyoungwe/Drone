import { describe, expect, it } from "vitest";
import { CHAT_THEME, highlightCode, normalizeLanguage, RESOURCE_THEME } from "./shiki-highlighter";

describe("shiki-highlighter", () => {
	it("normalizes language info strings", () => {
		expect(normalizeLanguage("Python:10-20 title")).toBe("python");
		expect(normalizeLanguage("  TSX  ")).toBe("tsx");
		expect(normalizeLanguage(undefined)).toBe("");
	});

	it("highlights allowlisted scientific/code languages and aliases with JS regex engine", async () => {
		const py = await highlightCode("def greet(x):\n  return x + 1", "py", CHAT_THEME.light);
		expect(py).not.toBeNull();
		expect(py?.language).toBe("python");
		expect(py?.lines.length).toBe(2);

		const sh = await highlightCode("echo hello", "bash", RESOURCE_THEME.dark);
		expect(sh).not.toBeNull();
		expect(sh?.language).toBe("shellscript");
		expect(sh?.lines[0]?.length).toBeGreaterThan(0);

		const rCode = await highlightCode("x <- c(1, 2, 3)", "r", CHAT_THEME.dark);
		expect(rCode).not.toBeNull();
		expect(rCode?.language).toBe("r");
	});

	it("gracefully falls back to null for unknown or non-allowlisted languages without throwing", async () => {
		expect(await highlightCode("hello", "unknown-custom-lang", CHAT_THEME.light)).toBeNull();
		expect(await highlightCode("hello", "../../../etc/passwd", RESOURCE_THEME.light)).toBeNull();
		expect(await highlightCode("hello", "text", CHAT_THEME.light)).toBeNull();
		expect(await highlightCode("hello", "", CHAT_THEME.light)).toBeNull();
	});

	it("loads every allowlisted language with the JS regex engine without throwing", async () => {
		const langs = [
			"python",
			"r",
			"shellscript",
			"json",
			"jsonc",
			"yaml",
			"toml",
			"markdown",
			"latex",
			"tex",
			"bibtex",
			"sql",
			"javascript",
			"typescript",
			"jsx",
			"tsx",
			"html",
			"css",
			"xml",
			"diff",
			"groovy",
			"julia",
			"perl",
			"c",
			"ini",
		];
		for (const lang of langs) {
			const result = await highlightCode("x = 1", lang, CHAT_THEME.light);
			expect(result?.language, lang).toBe(lang);
			expect(result?.lines.length, lang).toBe(1);
		}
	});
});
