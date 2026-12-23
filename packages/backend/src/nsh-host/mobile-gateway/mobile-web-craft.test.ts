import { describe, expect, it } from "vitest";
import { bootMobileScript, walkEls } from "../../../test/helpers/mobile-web-test-harness";
import { renderMobileWebHtml } from "./mobile-web-app";

describe("mobile web break-ui worst-case resilience", () => {
	it("formats thousands separators, omits empty optional permission subjects, middle-truncates long filenames, and caps 1,000+ rows at 80", async () => {
		const { getEl, emitSse } = await bootMobileScript((m) => {
			if (m === "sessions.list") {
				return Array.from({ length: 120 }, (_, i) => ({
					id: `s-${i}`,
					title: i === 0 ? "   " : `Session ${i}`,
					cwd: "/work/a",
					messageCount: i === 0 ? 1284 : Number.NaN,
				}));
			}
			if (m === "sessions.get") {
				return {
					meta: { id: "s-0", title: "   ", cwd: "/work/a" },
					messages: [
						{
							id: "m1",
							role: "assistant",
							content: "生成 /results/Q3_scVI_Atlas_Integration_FINAL_(revised)_v12_[approved_by_PI].tsv",
						},
					],
				};
			}
			return [];
		});
		getEl("btn-sessions").click();
		const drawerNodes = walkEls(getEl("session-sheet-body"));
		const sessionRows = drawerNodes.filter((n) => n.tag === "button" && n.className.startsWith("list-row"));
		expect(sessionRows.length).toBe(80);
		expect(drawerNodes.some((n) => n.textContent.includes("1,284 条"))).toBe(true);
		expect(drawerNodes.some((n) => n.textContent.includes("显示更多会话"))).toBe(true);
		sessionRows[0]?.click();
		await new Promise((r) => setTimeout(r, 15));
		emitSse({
			type: "permission_request",
			request: { requestId: "p-empty", action: "   ", subject: "   " },
		});

		const alertNodes = walkEls(getEl("chat-alerts"));
		expect(alertNodes.some((n) => n.textContent === "等你定 · 权限审批")).toBe(true);
		expect(alertNodes.some((n) => n.className === "card-sub mono")).toBe(false);

		const chipNodes = walkEls(getEl("chat-feed"));
		const chipName = chipNodes.find((n) => n.className === "file-chip-name");
		expect(chipName?.textContent).toContain("…");
		expect(chipName?.textContent.endsWith(".tsv")).toBe(true);
	});
});

describe("chat file chips with bracketed names", () => {
	it("keeps balanced brackets inside names and drops the prose parenthesis around a path", async () => {
		const { getEl } = await bootMobileScript((m) => {
			if (m === "sessions.list") return [{ id: "s-1", title: "t", cwd: "/w" }];
			if (m === "sessions.get") {
				const content = "输出 results/Copy_(2)_[v3].png（见 notes/plan.md）以及 (results/a.md)";
				return {
					meta: { id: "s-1", title: "t", cwd: "/w" },
					messages: [{ id: "m", role: "assistant", content }],
				};
			}
			return [];
		});
		getEl("btn-sessions").click();
		walkEls(getEl("session-sheet-body"))
			.find((n) => n.tag === "button" && n.className.startsWith("list-row"))
			?.click();
		await new Promise((r) => setTimeout(r, 15));
		const chips = walkEls(getEl("chat-feed"))
			.filter((n) => n.className === "file-chip")
			.map((n) => n.getAttribute("title"));
		expect(chips).toEqual(["results/Copy_(2)_[v3].png", "notes/plan.md", "results/a.md"]);
	});
});

describe("mobile-native platform baseline", () => {
	it("ships interactive-widget viewport, scheme-aware theme-color, gated :hover, coarse-pointer 16px select, and overscroll containment without disabling zoom", () => {
		const html = renderMobileWebHtml();
		expect(html).toContain("interactive-widget=resizes-content");
		expect(html).not.toContain("user-scalable=no");
		expect(html).not.toContain("maximum-scale=1");
		expect(html).toContain('media="(prefers-color-scheme: light)"');
		expect(html).toContain('media="(prefers-color-scheme: dark)"');
		expect(html).toContain('enterkeyhint="send"');
		expect(html).toContain("overscroll-behavior: none");
		expect(html).toContain("overscroll-behavior: contain");
		expect(html).toContain("touch-action: manipulation");
		expect(html).toContain("@media (hover: hover) and (pointer: fine)");
		expect(html).toContain("@media (pointer: coarse)");
	});
});

describe("review-animations motion craft", () => {
	it("uses custom Emil cubic-bezier curves, asymmetric sheet/button timing, GPU-only properties, and prefers-reduced-motion", () => {
		const html = renderMobileWebHtml();
		expect(html).not.toContain("transition: all");
		expect(html).not.toContain("scale(0)");
		expect(html).toContain("--ease-out: cubic-bezier(0.23, 1, 0.32, 1)");
		expect(html).toContain("--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)");
		expect(html).toContain("translateY(100%)");
		expect(html).toContain("@media (prefers-reduced-motion: reduce)");
	});
});

describe("emil-design-eng craft polish", () => {
	it("routes every color through light/dark tokens and ships no box-shadow", () => {
		const html = renderMobileWebHtml();
		expect(html).toContain('<meta name="color-scheme" content="light dark">');
		expect(html).toContain("@media (prefers-color-scheme: dark)");
		expect(html).not.toContain("box-shadow");
		const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
		const outsideTokens = css.replaceAll(/:root\s*\{[^}]*\}/g, "");
		expect(outsideTokens).not.toMatch(/#[0-9a-f]{3,6}\b|rgba?\(/i);
	});

	it("ships semi-transparent hairline borders, sheet drag grabber with momentum velocity dismissal (>0.11), and visibility-aware toast timer pause", () => {
		const html = renderMobileWebHtml();
		expect(html).toContain("--line: rgba(28, 27, 24, 0.09)");
		expect(html).toContain('class="sheet-grabber"');
		expect(html).toContain("SHEET_FLICK_VELOCITY = 0.11");
		expect(html).toContain("SHEET_OVERDRAG_DAMPING = 0.18");
		expect(html).toContain("setPointerCapture");
		expect(html).toContain("visibilitychange");
	});
});
