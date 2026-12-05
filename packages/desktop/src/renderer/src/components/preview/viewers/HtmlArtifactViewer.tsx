import { useEffect, useState } from "react";
import { getPi } from "../../../api";
import { useT } from "../../../i18n";
import { FigureAnnotator, type FigureSource } from "../../diff/FigureAnnotator";

export type PreviewTheme = "light" | "dark";

const STATIC_THEME_STYLES: Record<PreviewTheme, string> = {
	light:
		":where(:root){color-scheme:light;--color-canvas:#fafafa;--color-bg:#fafafa;--color-surface:#ffffff;--color-ink:#0a0a0a;--color-muted:#737373;--color-border:#e5e5e5;--color-accent:#2563eb;--background:#fafafa;--foreground:#0a0a0a;--card:#ffffff;--border:#e5e5e5;--primary:#2563eb}body{font:15px/1.7 system-ui,sans-serif;padding:20px;margin:0;color:var(--color-ink);background:var(--color-canvas);overflow-wrap:anywhere}img,svg,table{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid var(--color-border);padding:6px}pre{white-space:pre-wrap}",
	dark: ":where(:root){color-scheme:dark;--color-canvas:oklch(20.5% 0 0);--color-bg:oklch(20.5% 0 0);--color-surface:oklch(26.9% 0 0);--color-ink:oklch(98.5% 0 0);--color-muted:oklch(70.8% 0 0);--color-border:oklch(100% 0 0 / 0.1);--color-accent:#7c9cff;--background:oklch(20.5% 0 0);--foreground:oklch(98.5% 0 0);--card:oklch(26.9% 0 0);--border:oklch(100% 0 0 / 0.1);--primary:#7c9cff}body{font:15px/1.7 system-ui,sans-serif;padding:20px;margin:0;color:var(--color-ink);background:var(--color-canvas);overflow-wrap:anywhere}img,svg,table{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid var(--color-border);padding:6px}pre{white-space:pre-wrap}",
};

/** CSP + 空 sandbox 禁用脚本、表单、弹窗、外部子资源与宿主 API；配色跟随宿主主题。 */
export function htmlPreviewDocument(html: string, theme: PreviewTheme = "light"): string {
	// Template content is inert: it is never attached to the application DOM.
	const template = document.createElement("template");
	template.innerHTML = html.slice(0, 128 * 1024);
	template.content.querySelectorAll("script,iframe,object,embed,base,meta,link,template").forEach((el) => {
		el.remove();
	});
	for (const el of template.content.querySelectorAll("*")) {
		for (const attr of [...el.attributes]) {
			if (
				/^on/i.test(attr.name) ||
				["href", "xlink:href", "action", "formaction", "srcdoc", "target", "ping"].includes(
					attr.name.toLowerCase(),
				)
			)
				el.removeAttribute(attr.name);
		}
	}
	return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><style id="drone-host-theme">${STATIC_THEME_STYLES[theme]}</style></head><body>${template.innerHTML}</body></html>`;
}

/** 将宿主当前主题写入 drone-html:// URL query，供主进程协议注入对应深浅色变量。 */
export function appendThemeQuery(rawUrl: string, theme: PreviewTheme): string {
	try {
		const parsed = new URL(rawUrl);
		parsed.searchParams.set("theme", theme);
		return parsed.toString();
	} catch {
		const sep = rawUrl.includes("?") ? "&" : "?";
		return `${rawUrl}${sep}theme=${theme}`;
	}
}

function readHostTheme(): PreviewTheme {
	const attr = document.documentElement.dataset.theme;
	if (attr === "dark" || attr === "light") return attr;
	if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
		return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
	}
	return "light";
}

function useHostTheme(): PreviewTheme {
	const [theme, setTheme] = useState<PreviewTheme>(readHostTheme);
	useEffect(() => {
		setTheme(readHostTheme());
		const observer = new MutationObserver(() => {
			setTheme(readHostTheme());
		});
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme"],
		});
		return () => observer.disconnect();
	}, []);
	return theme;
}

export interface HtmlArtifactViewerProps {
	text: string;
	name: string;
	source?: FigureSource;
	path?: string;
}

/**
 * 主题自适应 HTML 沙盒预览器：
 * - 存在受控本地文件源（source.href）时默认开启交互沙盒（drone-html:// + sandbox="allow-scripts"）；
 * - 实时跟随宿主浅色/深色主题同步 `?theme=dark|light` 及静态沙盒兜底样式；
 * - 顶栏提供一键切换「交互预览 / 静态沙盒」，交互通道失败时自动回退静态沙盒并提示原因。
 */
export function HtmlArtifactViewer({ text, name, source, path }: HtmlArtifactViewerProps) {
	const t = useT();
	const href = source?.href;
	const cwd = source?.cwd;
	const theme = useHostTheme();
	const [interactive, setInteractive] = useState(() => Boolean(href));
	const [url, setUrl] = useState<string | null>(null);
	const [error, setError] = useState("");

	useEffect(() => {
		setInteractive(Boolean(href));
	}, [href]);

	useEffect(() => {
		setUrl(null);
		setError("");
		if (!interactive || !href) return;
		let cancelled = false;
		void getPi()
			.htmlPreviewUrl(href, cwd)
			.then((next) => {
				if (!cancelled) setUrl(next);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setInteractive(false);
				setError(
					t("resource.html.interactiveFailed", { error: err instanceof Error ? err.message : String(err) }),
				);
			});
		return () => {
			cancelled = true;
		};
	}, [interactive, href, cwd, t]);

	const themedUrl = url ? appendThemeQuery(url, theme) : null;
	const frame =
		interactive && themedUrl ? (
			<iframe
				title={name}
				className="resource-html-frame"
				sandbox="allow-scripts"
				referrerPolicy="no-referrer"
				src={themedUrl}
			/>
		) : (
			<iframe
				title={name}
				className="resource-html-frame"
				sandbox=""
				referrerPolicy="no-referrer"
				srcDoc={htmlPreviewDocument(text, theme)}
			/>
		);

	return (
		<div className="html-artifact-viewer" data-testid="html-artifact-viewer" data-theme-mode={theme}>
			<p className="resource-notice">
				{interactive ? t("resource.html.interactiveNotice") : t("resource.html.staticNotice")}
			</p>
			{error && (
				<p role="alert" className="resource-notice">
					{error}
				</p>
			)}
			{href && (
				<div className="resource-data-tools" role="toolbar" aria-label={name}>
					<button type="button" aria-pressed={interactive} onClick={() => setInteractive((prev) => !prev)}>
						{interactive ? t("resource.html.static") : t("resource.html.interactive")}
					</button>
				</div>
			)}
			{source ? (
				<FigureAnnotator source={source} name={name} path={path ?? source.href} block>
					{frame}
				</FigureAnnotator>
			) : (
				frame
			)}
		</div>
	);
}
