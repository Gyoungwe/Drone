import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlideDeckRecord } from "@gyoungwe/drone-contracts/nsh-protocol";
import { describe, expect, it } from "vitest";
import type { NshHostContext } from "../types";
import { inlineSafeSvgImages, sanitizeSvgForThumbnail } from "./slides-svg";

async function makeDeckFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "slides-svg-sec-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const deckDir = join(root, "deck");
	const agentDir = join(root, "agent");
	await Promise.all([
		mkdir(join(deckDir, "svg_final"), { recursive: true }),
		mkdir(agentDir, { recursive: true }),
	]);
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	const deck = {
		id: "deck-1",
		deckDir,
		workspaceCwd: root,
		bindingMode: "standalone",
	} as SlideDeckRecord;
	return { ctx, deck, svgPath: join(deckDir, "svg_final", "slide_1.svg") };
}

describe("slides-svg security hardening", () => {
	it("blocks external href hidden after '>' inside quoted attributes", async ({ onTestFinished }) => {
		const { ctx, deck, svgPath } = await makeDeckFixture(onTestFinished);
		const payload = '<svg><image alt="a>b" href="https://evil.example/leak.png"/></svg>';
		await expect(inlineSafeSvgImages(ctx, deck, svgPath, payload)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});

		const singleQuoted = `<svg><use data-expr='x>y' href='https://evil.example/x.svg#a'/></svg>`;
		await expect(inlineSafeSvgImages(ctx, deck, svgPath, singleQuoted)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	});

	it("strips DOCTYPE, ENTITY declarations, and CDATA sections during thumbnail sanitization", () => {
		const dtdSvg = [
			'<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [',
			'  <!ENTITY xxe SYSTEM "file:///etc/passwd">',
			"]>",
			"<svg><![CDATA[<script>alert(1)</script>]]><text>Clean Title</text></svg>",
		].join("\n");
		const sanitized = sanitizeSvgForThumbnail(dtdSvg);
		expect(sanitized).not.toBeNull();
		expect(sanitized).not.toContain("<!DOCTYPE");
		expect(sanitized).not.toContain("<!ENTITY");
		expect(sanitized).not.toContain("<![CDATA[");
		expect(sanitized).not.toContain("<script>");
		expect(sanitized).toContain("<text>Clean Title</text>");
	});

	it("blocks obfuscated CSS comments and hex escapes inside <style> blocks and style attributes", async ({
		onTestFinished,
	}) => {
		const { ctx, deck, svgPath } = await makeDeckFixture(onTestFinished);
		const commentBypass =
			"<svg><style>.a{background:u/*x*/rl(https://evil.example/beacon.png)}</style></svg>";
		expect(sanitizeSvgForThumbnail(commentBypass)).toBeNull();
		await expect(inlineSafeSvgImages(ctx, deck, svgPath, commentBypass)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});

		const hexEscapeBypass = "<svg><style>.a{background:\\75 rl(https://evil.example/hex.png)}</style></svg>";
		expect(sanitizeSvgForThumbnail(hexEscapeBypass)).toBeNull();
		await expect(inlineSafeSvgImages(ctx, deck, svgPath, hexEscapeBypass)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});

		const importCommentBypass = "<svg><style>@im/*x*/port url('https://evil.example/a.css');</style></svg>";
		expect(sanitizeSvgForThumbnail(importCommentBypass)).toBeNull();

		const attrBypass = '<svg><rect style="fill:u/*x*/rl(https://evil.example/attr.png)"/></svg>';
		expect(sanitizeSvgForThumbnail(attrBypass)).toBeNull();
		await expect(inlineSafeSvgImages(ctx, deck, svgPath, attrBypass)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});

		const safeStyle = "<svg><style>.a{fill:url(#grad1);color:#111}</style><rect class='a'/></svg>";
		expect(sanitizeSvgForThumbnail(safeStyle)).toContain("url(#grad1)");
	});
});
