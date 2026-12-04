import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const BROWSER_TOOL = /playwright|browser/i;
const CLOUDFLARE_BODY = /cf-chl|challenge-platform|just a moment|checking your browser/i;

export interface CloudflareAskCopy {
	title: string;
	body: string;
	continueLabel: string;
	skipLabel: string;
	retryNote: string;
	skipNote: string;
}

export interface CloudflareToolEvent {
	toolName: string;
	content?: unknown;
	isError?: boolean;
}

export interface CloudflareToolRewrite {
	content: { type: "text"; text: string }[];
	isError?: boolean;
}

function headerValue(headers: unknown, name: string): string {
	if (!headers || typeof headers !== "object") return "";
	const readable = headers as { get?: (header: string) => unknown };
	if (typeof readable.get === "function") return String(readable.get(name) ?? "").trim();
	for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
		if (key.toLowerCase() === name.toLowerCase()) return String(value ?? "").trim();
	}
	return "";
}

/** Header or body signals that a response is a Cloudflare interstitial. */
export function looksLikeCloudflare(headers: unknown, sample: string | null | undefined): boolean {
	if (headerValue(headers, "cf-mitigated")) return true;
	return CLOUDFLARE_BODY.test(sample ?? "");
}

function replyLanguageFromEnv(): string | undefined {
	for (const candidate of [
		process.env.PI_CORE_REPLY_LANGUAGE,
		process.env.PI_RESEARCH_REPLY_LANGUAGE,
		process.env.DRONE_REPLY_LANGUAGE,
	]) {
		const trimmed = candidate?.trim();
		if (trimmed) return trimmed;
	}
	return undefined;
}

/** Dialog copy selected by the current reply language. */
export function cloudflareAskCopy(language = ""): CloudflareAskCopy {
	if (language.toLowerCase().startsWith("zh")) {
		return {
			title: "需要你完成浏览器验证",
			body: "这是 Cloudflare 人机验证。请在已经打开的窗口里完成，程序不会绕过。",
			continueLabel: "我已完成，继续",
			skipLabel: "跳过这个来源",
			retryNote: "请重新读取同一页面，不要绕过，刚才的挑战页不是证据",
			skipNote: "已跳过这个来源。挑战页不是证据，不要重试，也不要绕过。",
		};
	}
	return {
		title: "Browser verification needed",
		body: "This is a Cloudflare human check. Finish it in the browser window that is already open. The program will not bypass it.",
		continueLabel: "I've finished, continue",
		skipLabel: "Skip this source",
		retryNote: "Re-read the same page. Do not bypass it. The challenge page you just saw is not evidence.",
		skipNote:
			"This source was skipped. The challenge page is not evidence. Do not retry and do not bypass it.",
	};
}

function resultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (typeof block === "string") return block;
			const text = (block as { text?: unknown } | null)?.text;
			return typeof text === "string" ? text : "";
		})
		.join("\n");
}

/**
 * When a browser tool comes back with a Cloudflare interstitial, ask the user once.
 * Continue tells the model to re-read the page. Skip or closing the card is not evidence.
 * No ask UI leaves the original result untouched.
 */
export async function cloudflareToolResult(
	event: CloudflareToolEvent,
	ask?: () => Promise<"continue" | "skip" | undefined>,
): Promise<CloudflareToolRewrite | undefined> {
	if (!BROWSER_TOOL.test(event.toolName || "")) return undefined;
	if (!looksLikeCloudflare(null, resultText(event.content))) return undefined;
	if (!ask) return undefined;
	const copy = cloudflareAskCopy(replyLanguageFromEnv());
	let choice: "continue" | "skip" | undefined;
	try {
		choice = await ask();
	} catch {
		choice = "skip";
	}
	if (choice === "continue") return { content: [{ type: "text", text: copy.retryNote }] };
	return { content: [{ type: "text", text: copy.skipNote }], isError: true };
}

export function registerCloudflareAsk(pi: ExtensionAPI): void {
	pi.on("tool_result", async (event, ctx: ExtensionContext) => {
		const select = ctx.ui?.select;
		if (typeof select !== "function") return undefined;
		return cloudflareToolResult(event, async () => {
			const copy = cloudflareAskCopy(replyLanguageFromEnv());
			const choice = await select(
				`${copy.title}\n\n${copy.body}`,
				[copy.continueLabel, copy.skipLabel],
				ctx.signal ? { signal: ctx.signal } : undefined,
			);
			return choice === copy.continueLabel ? "continue" : "skip";
		});
	});
}
