import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	HTML_PREVIEW_CSP,
	handleHtmlPreviewRequest,
	issueHtmlPreviewUrl,
	resetHtmlPreviewRoots,
} from "./html-preview-protocol";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "drone-html-preview-"));
	resetHtmlPreviewRoots();
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

describe("interactive HTML preview protocol", () => {
	it("serves the issued file and its sibling assets with a no-network CSP", async () => {
		await mkdir(join(root, "fig", "lib"), { recursive: true });
		await writeFile(join(root, "fig", "plot.html"), "<script src='lib/plotly.js'></script>");
		await writeFile(join(root, "fig", "lib", "plotly.js"), "window.Plotly = {};");
		const url = await issueHtmlPreviewUrl(join(root, "fig", "plot.html"));
		expect(url).toMatch(/^drone-html:\/\/[0-9a-f]{32}\/plot\.html$/);

		const page = await handleHtmlPreviewRequest(new Request(url));
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
		expect(page.headers.get("content-security-policy")).toBe(HTML_PREVIEW_CSP);
		expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'");
		expect(await page.text()).toContain("plotly");

		const script = await handleHtmlPreviewRequest(new Request(url.replace("plot.html", "lib/plotly.js")));
		expect(script.status).toBe(200);
		expect(script.headers.get("content-type")).toContain("javascript");
	});

	it("refuses traversal, unknown tokens, non-GET and non-HTML entry files", async () => {
		await mkdir(join(root, "fig"));
		await writeFile(join(root, "fig", "index.html"), "<p>ok</p>");
		await writeFile(join(root, "secret.txt"), "nope");
		const url = await issueHtmlPreviewUrl(join(root, "fig", "index.html"));
		const token = new URL(url).hostname;
		expect(
			(await handleHtmlPreviewRequest(new Request(`drone-html://${token}/..%2Fsecret.txt`))).status,
		).toBe(403);
		const dotted = await handleHtmlPreviewRequest(new Request(`drone-html://${token}/%2e%2e/secret.txt`));
		expect(dotted.status).not.toBe(200);
		expect(
			(await handleHtmlPreviewRequest(new Request(`drone-html://${"0".repeat(32)}/index.html`))).status,
		).toBe(404);
		expect((await handleHtmlPreviewRequest(new Request(url, { method: "POST", body: "x" }))).status).toBe(
			405,
		);
		await expect(issueHtmlPreviewUrl(join(root, "secret.txt"))).rejects.toThrow(/html/);
	});

	it.skipIf(process.platform === "win32")("refuses symlinks that escape the preview directory", async () => {
		await mkdir(join(root, "fig"));
		await writeFile(join(root, "fig", "index.html"), "<p>ok</p>");
		await writeFile(join(root, "secret.txt"), "nope");
		await symlink(join(root, "secret.txt"), join(root, "fig", "link.txt"));
		const url = await issueHtmlPreviewUrl(join(root, "fig", "index.html"));
		const response = await handleHtmlPreviewRequest(new Request(url.replace("index.html", "link.txt")));
		expect(response.status).toBe(403);
	});

	it("reuses one token per directory", async () => {
		await writeFile(join(root, "a.html"), "a");
		await writeFile(join(root, "b.html"), "b");
		const a = new URL(await issueHtmlPreviewUrl(join(root, "a.html"))).hostname;
		const b = new URL(await issueHtmlPreviewUrl(join(root, "b.html"))).hostname;
		expect(a).toBe(b);
	});
});

describe("interactive HTML preview protocol — host theme injection", () => {
	it("injects zero-specificity host theme variables for ?theme=dark and ?theme=light while preserving CSP", async () => {
		await writeFile(
			join(root, "dashboard.html"),
			"<!doctype html><html><head><title>Volcano</title></head><body><main>hi</main></body></html>",
		);
		const url = await issueHtmlPreviewUrl(join(root, "dashboard.html"));

		const darkRes = await handleHtmlPreviewRequest(new Request(`${url}?theme=dark`));
		expect(darkRes.status).toBe(200);
		expect(darkRes.headers.get("content-security-policy")).toBe(HTML_PREVIEW_CSP);
		const darkHtml = await darkRes.text();
		expect(darkHtml).toContain('<head><style id="drone-host-theme">:where(:root){color-scheme:dark;');
		expect(darkHtml).toContain("--color-surface:oklch(26.9% 0 0)");
		expect(darkHtml).toContain("--primary:#7c9cff");

		const lightRes = await handleHtmlPreviewRequest(new Request(`${url}?theme=light`));
		expect(lightRes.status).toBe(200);
		expect(lightRes.headers.get("content-security-policy")).toBe(HTML_PREVIEW_CSP);
		const lightHtml = await lightRes.text();
		expect(lightHtml).toContain('<head><style id="drone-host-theme">:where(:root){color-scheme:light;');
		expect(lightHtml).toContain("--color-surface:#ffffff");
		expect(lightHtml).toContain("--primary:#2563eb");
	});

	it("prepends host theme style when HTML has no <head> and leaves non-HTML assets untouched", async () => {
		await mkdir(join(root, "fig"), { recursive: true });
		await writeFile(join(root, "fig", "fragment.htm"), "<div>chart</div>");
		const jsBytes = Buffer.from("console.log('raw-js');\n", "utf8");
		await writeFile(join(root, "fig", "app.js"), jsBytes);
		const url = await issueHtmlPreviewUrl(join(root, "fig", "fragment.htm"));

		const htmRes = await handleHtmlPreviewRequest(new Request(`${url}?theme=dark`));
		expect(htmRes.status).toBe(200);
		expect(await htmRes.text()).toMatch(
			/^<style id="drone-host-theme">:where\(:root\)\{color-scheme:dark;.*<\/style><div>chart<\/div>$/,
		);

		const jsUrl = `${url.replace("fragment.htm", "app.js")}?theme=dark`;
		const jsRes = await handleHtmlPreviewRequest(new Request(jsUrl));
		expect(jsRes.status).toBe(200);
		expect(jsRes.headers.get("content-security-policy")).toBe(HTML_PREVIEW_CSP);
		expect(Buffer.from(await jsRes.arrayBuffer()).equals(jsBytes)).toBe(true);
	});

	it("preserves standards mode after <!doctype html> without <head> and ignores arbitrary ?theme values", async () => {
		const noHeadHtml = '<!doctype html><html><body><script>const tag = "<head>";</script></body></html>';
		await writeFile(join(root, "standards.html"), noHeadHtml);
		const url = await issueHtmlPreviewUrl(join(root, "standards.html"));

		const darkRes = await handleHtmlPreviewRequest(new Request(`${url}?theme=dark`));
		expect(darkRes.status).toBe(200);
		const darkHtml = await darkRes.text();
		expect(darkHtml.startsWith('<!doctype html><style id="drone-host-theme">')).toBe(true);
		expect(darkHtml).toContain('const tag = "<head>";');

		const evilThemeRes = await handleHtmlPreviewRequest(
			new Request(`${url}?theme=${encodeURIComponent("dark}<script>alert(1)</script>")}`),
		);
		expect(evilThemeRes.status).toBe(200);
		expect(evilThemeRes.headers.get("content-security-policy")).toBe(HTML_PREVIEW_CSP);
		expect(await evilThemeRes.text()).toBe(noHeadHtml);
	});
});
