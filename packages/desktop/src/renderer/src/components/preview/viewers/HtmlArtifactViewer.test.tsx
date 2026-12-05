// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../../i18n";
import { appendThemeQuery, HtmlArtifactViewer, htmlPreviewDocument } from "./HtmlArtifactViewer";

vi.stubGlobal("React", React);
vi.mock("../../diff/FigureAnnotator", () => ({
	FigureAnnotator: ({ children }: { children: React.ReactNode }) => (
		<div data-testid="figure-annotator">{children}</div>
	),
}));

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	document.documentElement.dataset.theme = "light";
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("HtmlArtifactViewer", () => {
	it("defaults to interactive sandbox with host theme query when source.href is provided", async () => {
		const htmlPreviewUrl = vi.fn(async () => "drone-html://abcdef0123456789abcdef0123456789/volcano.html");
		vi.stubGlobal("pi", { htmlPreviewUrl });

		render(
			<HtmlArtifactViewer
				text="<h1>Volcano</h1>"
				name="volcano.html"
				source={{ href: "/tmp/volcano.html", cwd: "/tmp" }}
			/>,
		);

		const toggle = screen.getByRole("button", { name: "静态沙盒" });
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		await waitFor(() => expect(htmlPreviewUrl).toHaveBeenCalledWith("/tmp/volcano.html", "/tmp"));

		const iframe = await waitFor(() => {
			const el = screen.getByTitle("volcano.html");
			expect(el.getAttribute("src")).toBe(
				"drone-html://abcdef0123456789abcdef0123456789/volcano.html?theme=light",
			);
			return el;
		});
		expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");

		await act(async () => {
			document.documentElement.dataset.theme = "dark";
		});
		await waitFor(() =>
			expect(screen.getByTitle("volcano.html").getAttribute("src")).toBe(
				"drone-html://abcdef0123456789abcdef0123456789/volcano.html?theme=dark",
			),
		);
	});

	it("toggles cleanly between interactive sandbox and static sandbox", async () => {
		vi.stubGlobal("pi", {
			htmlPreviewUrl: vi.fn(async () => "drone-html://11111111111111111111111111111111/plot.html"),
		});
		render(
			<HtmlArtifactViewer
				text="<p>Chart</p><script>alert(1)</script>"
				name="plot.html"
				source={{ href: "/tmp/plot.html" }}
			/>,
		);

		await waitFor(() => expect(screen.getByTitle("plot.html").getAttribute("src")).toContain("?theme=light"));
		fireEvent.click(screen.getByRole("button", { name: "静态沙盒" }));

		const toggle = screen.getByRole("button", { name: "交互预览" });
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		const staticFrame = screen.getByTitle("plot.html");
		expect(staticFrame.getAttribute("sandbox")).toBe("");
		expect(staticFrame.getAttribute("srcdoc")).not.toContain("<script>");
		expect(staticFrame.getAttribute("srcdoc")).toContain("<p>Chart</p>");
	});
});

describe("HtmlArtifactViewer — fallback and static sanitization", () => {
	it("falls back to static sandbox and shows alert when interactive URL issuance fails", async () => {
		vi.stubGlobal("pi", {
			htmlPreviewUrl: vi.fn(async () => {
				throw new Error("outside workspace");
			}),
		});
		render(
			<HtmlArtifactViewer text="<p>Fallback</p>" name="bad.html" source={{ href: "/outside/bad.html" }} />,
		);

		const alert = await screen.findByRole("alert");
		expect(alert.textContent).toContain("outside workspace");
		expect(screen.getByRole("button", { name: "交互预览" }).getAttribute("aria-pressed")).toBe("false");
		expect(screen.getByTitle("bad.html").getAttribute("sandbox")).toBe("");
	});

	it("renders dark-themed static srcdoc when host theme is dark and sanitizes scripts/handlers", () => {
		const doc = htmlPreviewDocument('<div onclick="evil()"><script>x()</script><p>Safe</p></div>', "dark");
		expect(doc).toContain("color-scheme:dark");
		expect(doc).toContain("--color-canvas:oklch(20.5% 0 0)");
		expect(doc).toContain("<p>Safe</p>");
		expect(doc).not.toContain("<script>");
		expect(doc).not.toContain("onclick");
		expect(appendThemeQuery("drone-html://abc/index.html?foo=1", "dark")).toBe(
			"drone-html://abc/index.html?foo=1&theme=dark",
		);
	});
});
