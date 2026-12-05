/**
 * 宿主独立授权窗的页面（主进程生成，纯函数）：与渲染层 EditorialModal 同一套外观——
 * 2px 琥珀顶条、头 / 底细线分隔、18px 圆角细边卡片、黑色胶囊主按钮。页面里没有脚本：
 * 两个按钮只是带一次性 nonce 的链接，由主进程拦截导航取得决定（见 host-prompt-window.ts）。
 */

export interface HostPromptRequest {
	/** 小标题（这类授权的名称，如「插件后台权限」） */
	readonly kind: string;
	/** 主标题（一句话：要你决定什么） */
	readonly title: string;
	/** 正文：段落以空行分隔，「标签：内容」加粗标签，「- 」行成列表 */
	readonly detail: string;
	readonly approve: string;
	readonly deny: string;
	/** 底栏左侧提示（如「关闭窗口或按 Esc 即为拒绝」） */
	readonly hint: string;
}

/** 与 styles/globals.css 的语义 Token 同值（主进程页面读不到渲染层 CSS 变量）。 */
const PALETTE = {
	light: {
		canvas: "#fafafa",
		surface: "#ffffff",
		hover: "#f5f5f5",
		border: "#e5e5e5",
		borderStrong: "#d4d4d4",
		ink: "#0a0a0a",
		ink2: "#404040",
		inkDim: "#737373",
		onInk: "#ffffff",
		warn: "#a3540a",
	},
	dark: {
		canvas: "oklch(20.5% 0 0)",
		surface: "oklch(26.9% 0 0)",
		hover: "oklch(31% 0 0)",
		border: "oklch(100% 0 0 / 0.1)",
		borderStrong: "oklch(100% 0 0 / 0.15)",
		ink: "oklch(98.5% 0 0)",
		ink2: "oklch(87% 0 0)",
		inkDim: "oklch(70.8% 0 0)",
		onInk: "oklch(20.5% 0 0)",
		warn: "#f0b84a",
	},
} as const;

export const HOST_PROMPT_WIDTH = 520;

const escapeHtml = (text: string) => text.replaceAll(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** 绝对路径用等宽小字（先转义，路径里不会出现被转义的字符） */
const PATH = /((?:~|\/)(?:[\w.\-~]+\/)+[\w.\-~]*)/g;
const inline = (text: string) => escapeHtml(text).replaceAll(PATH, "<code>$1</code>");

/** 段首「标签：」（2–10 个字、不含空格）加粗 */
const LABEL = /^([^：:\s]{2,10})[：:]\s*(.*)$/;

function paragraph(block: string): string {
	const out: string[] = [];
	let items: string[] = [];
	const flush = () => {
		if (items.length) out.push(`<ul>${items.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
		items = [];
	};
	for (const line of block.split("\n")) {
		if (/^\s*[-•]\s+/.test(line)) {
			items.push(line.replace(/^\s*[-•]\s+/, ""));
			continue;
		}
		flush();
		const label = LABEL.exec(line);
		out.push(
			label?.[1] && out.length === 0
				? `<p><strong>${escapeHtml(label[1])}</strong>${label[2] ? inline(label[2]) : ""}</p>`
				: `<p>${inline(line)}</p>`,
		);
	}
	flush();
	return `<section>${out.join("")}</section>`;
}

export function hostPromptBody(detail: string): string {
	return detail
		.trim()
		.split(/\n\s*\n/)
		.map(paragraph)
		.join("");
}

/** 估算窗口高度：头 + 底约 140px，正文每行约 38 个全角字、行高 20px，段间 12px；超出上限后正文区滚动 */
export function hostPromptHeight(request: Pick<HostPromptRequest, "detail">): number {
	const lines = request.detail
		.trim()
		.split("\n")
		.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 38)), 0);
	const gaps = request.detail.split(/\n\s*\n/).length * 12;
	return Math.min(680, Math.max(240, 140 + lines * 20 + gaps));
}

function styles(dark: boolean): string {
	const c = dark ? PALETTE.dark : PALETTE.light;
	return `*{box-sizing:border-box}html,body{margin:0;height:100%;background:transparent}
body{font:13px/20px -apple-system,"PingFang SC","Hiragino Sans GB",system-ui,sans-serif;color:${c.ink2};-webkit-user-select:none}
.card{display:flex;flex-direction:column;height:100%;overflow:hidden;border:1px solid ${c.borderStrong};border-radius:18px;background:${c.surface}}
.accent{height:2px;flex:none;background:${c.warn}}
header{flex:none;padding:16px 20px 12px;border-bottom:1px solid ${c.border};-webkit-app-region:drag}
.kind{margin:0;font-size:12px;line-height:18px;color:${c.inkDim}}
h1{margin:2px 0 0;font-size:15px;font-weight:600;line-height:22px;color:${c.ink}}
main{flex:1;min-height:0;overflow-y:auto;padding:16px 20px;display:flex;flex-direction:column;gap:12px;-webkit-user-select:text}
section p{margin:0}section p+p{margin-top:4px}strong{display:block;margin-bottom:2px;font-size:12px;font-weight:600;color:${c.ink}}
ul{margin:4px 0 0;padding:0;list-style:none}li{position:relative;padding-left:12px}li+li{margin-top:2px}
li::before{content:"";position:absolute;left:2px;top:9px;width:3px;height:3px;border-radius:999px;background:${c.inkDim}}
code{font:400 12px/18px "SF Mono",ui-monospace,Menlo,monospace;color:${c.ink};overflow-wrap:anywhere}
footer{flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 20px;border-top:1px solid ${c.border};background:${c.canvas}}
.hint{font-size:12px;color:${c.inkDim}}.actions{display:flex;gap:8px}
a{display:inline-flex;align-items:center;height:32px;padding:0 14px;border:1px solid ${c.borderStrong};border-radius:8px;background:${c.surface};color:${c.ink};font-size:13px;font-weight:500;text-decoration:none}
a:hover{background:${c.hover}}a.primary{border-color:transparent;border-radius:999px;background:${c.ink};color:${c.onInk}}a.primary:hover{opacity:.9}`;
}

/** 完整页面：CSP 禁止一切脚本与外部资源 */
export function hostPromptPage(request: HostPromptRequest, nonce: string, dark: boolean): string {
	const link = (decision: "allow" | "deny") => `drone-host-prompt://${nonce}/${decision}`;
	return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escapeHtml(request.kind)}</title><style>${styles(dark)}</style></head><body><div class="card">
<div class="accent"></div><header><p class="kind">${escapeHtml(request.kind)}</p><h1>${escapeHtml(request.title)}</h1></header>
<main>${hostPromptBody(request.detail)}</main>
<footer><span class="hint">${escapeHtml(request.hint)}</span><span class="actions">
<a href="${link("deny")}">${escapeHtml(request.deny)}</a><a class="primary" href="${link("allow")}">${escapeHtml(request.approve)}</a>
</span></footer></div></body></html>`;
}
