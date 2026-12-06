/**
 * 共享 Shiki 高亮器（只读代码块用）。
 *
 * 全应用只有一个实例：使用 shiki/core + JS 正则引擎（免打包 622 KB Oniguruma WASM），
 * 只注册 4 个已用主题与 25 种科研/生信常用语言白名单，按需动态加载语法。
 * - 绝不动态 import 用户提供的模块或 URL；白名单外语言平滑降级为纯文本不抛错。
 * - 聊天代码块用 vitesse-light/vitesse-dark，资源预览用 github-light/github-dark。
 */
import type { HighlighterCore, LanguageRegistration, ThemedToken, ThemeRegistrationAny } from "shiki/core";

export const CHAT_THEME = { light: "vitesse-light", dark: "vitesse-dark" } as const;
export const RESOURCE_THEME = { light: "github-light", dark: "github-dark" } as const;

const ALL_THEMES = [CHAT_THEME.light, CHAT_THEME.dark, RESOURCE_THEME.light, RESOURCE_THEME.dark] as const;

export type ThemeName = (typeof ALL_THEMES)[number];

type LangLoader = () => Promise<{ default: LanguageRegistration | LanguageRegistration[] }>;

/** 25 种科研/生信/代码白名单语言（按需拆 chunk，避免打包 Shiki 全量 241 语种）。 */
const LANG_LOADERS: Record<string, LangLoader> = {
	python: () => import("shiki/langs/python.mjs"),
	r: () => import("shiki/langs/r.mjs"),
	shellscript: () => import("shiki/langs/shellscript.mjs"),
	json: () => import("shiki/langs/json.mjs"),
	jsonc: () => import("shiki/langs/jsonc.mjs"),
	yaml: () => import("shiki/langs/yaml.mjs"),
	toml: () => import("shiki/langs/toml.mjs"),
	markdown: () => import("shiki/langs/markdown.mjs"),
	latex: () => import("shiki/langs/latex.mjs"),
	tex: () => import("shiki/langs/tex.mjs"),
	bibtex: () => import("shiki/langs/bibtex.mjs"),
	sql: () => import("shiki/langs/sql.mjs"),
	javascript: () => import("shiki/langs/javascript.mjs"),
	typescript: () => import("shiki/langs/typescript.mjs"),
	jsx: () => import("shiki/langs/jsx.mjs"),
	tsx: () => import("shiki/langs/tsx.mjs"),
	html: () => import("shiki/langs/html.mjs"),
	css: () => import("shiki/langs/css.mjs"),
	xml: () => import("shiki/langs/xml.mjs"),
	diff: () => import("shiki/langs/diff.mjs"),
	groovy: () => import("shiki/langs/groovy.mjs"),
	julia: () => import("shiki/langs/julia.mjs"),
	perl: () => import("shiki/langs/perl.mjs"),
	c: () => import("shiki/langs/c.mjs"),
	ini: () => import("shiki/langs/ini.mjs"),
};

/** 常见代码围栏别名归口到白名单规范名，共享同一 chunk。 */
const LANG_ALIASES: Record<string, string> = {
	py: "python",
	bash: "shellscript",
	sh: "shellscript",
	shell: "shellscript",
	zsh: "shellscript",
	yml: "yaml",
	md: "markdown",
	js: "javascript",
	ts: "typescript",
};

const highlighterState: { promise?: Promise<HighlighterCore> } = {};

/** 主题注册一次即可；语法按需补充。并发调用共享同一 Promise，初始化失败时清空以便后续重试。 */
function getHighlighter(): Promise<HighlighterCore> {
	highlighterState.promise ??= Promise.all([
		import("shiki/core"),
		import("shiki/engine/javascript"),
		import("shiki/themes/vitesse-light.mjs"),
		import("shiki/themes/vitesse-dark.mjs"),
		import("shiki/themes/github-light.mjs"),
		import("shiki/themes/github-dark.mjs"),
	])
		.then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, ...themes]) =>
			createHighlighterCore({
				themes: themes.map((m) => m.default as ThemeRegistrationAny),
				langs: [],
				engine: createJavaScriptRegexEngine(),
			}),
		)
		.catch((error: unknown) => {
			highlighterState.promise = undefined;
			throw error;
		});
	return highlighterState.promise;
}

/** 语言归一：取 info string 的第一段（去 `:line` 后缀），空则空串。 */
export function normalizeLanguage(language: string | undefined): string {
	const first = (language ?? "").trim().split(/\s+/)[0] ?? "";
	return first.split(":")[0]?.toLowerCase() ?? "";
}

/** 只加载白名单语法：不在白名单里的语言名（任意模块/URL 注入或冷门语言）一律当纯文本。 */
function resolveBundled(language: string): string | "text" {
	const canonical = (Object.hasOwn(LANG_ALIASES, language) ? LANG_ALIASES[language] : undefined) ?? language;
	return Object.hasOwn(LANG_LOADERS, canonical) ? canonical : "text";
}

export interface HighlightedCode {
	lines: ThemedToken[][];
	/** 实际用于高亮的语言（未知语言降级为 text）。 */
	language: string;
}

/**
 * 高亮一段代码。未知语言返回 null —— 调用方据此回退到等宽纯文本，不抛错。
 */
export async function highlightCode(
	code: string,
	language: string,
	theme: ThemeName,
): Promise<HighlightedCode | null> {
	const lang = resolveBundled(normalizeLanguage(language));
	if (lang === "text") return null;
	const loader = LANG_LOADERS[lang];
	if (!loader) return null;
	const highlighter = await getHighlighter();
	if (!highlighter.getLoadedLanguages().includes(lang)) {
		const mod = await loader();
		await highlighter.loadLanguage(mod.default);
	}
	const { tokens } = highlighter.codeToTokens(code, { lang, theme });
	return { lines: tokens, language: lang };
}
