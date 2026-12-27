import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlideDeckRecord } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it } from "vitest";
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
	const commentBypass = "<svg><style>.a{background:u/*x*/rl(https://evil.example/beacon.png)}</style></svg>";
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

it("blocks PI/CDATA quote-smuggling, unsafe XML PIs, and DTD internal subsets", async ({
	onTestFinished,
}) => {
	const { ctx, deck, svgPath } = await makeDeckFixture(onTestFinished);

	const piQuoteSmuggle =
		'<svg><?pi " ?><script>alert(1)</script><image href="https://evil.example/pi.png"/><?pi " ?></svg>';
	expect(sanitizeSvgForThumbnail(piQuoteSmuggle)).toBeNull();
	await expect(inlineSafeSvgImages(ctx, deck, svgPath, piQuoteSmuggle)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	const xmlStylesheet =
		'<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg><text>Hi</text></svg>';
	expect(sanitizeSvgForThumbnail(xmlStylesheet)).not.toContain("xml-stylesheet");
	await expect(inlineSafeSvgImages(ctx, deck, svgPath, xmlStylesheet)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	const xmlDeclOk = '<?xml version="1.0" encoding="UTF-8"?><svg><text>Safe</text></svg>';
	expect(await inlineSafeSvgImages(ctx, deck, svgPath, xmlDeclOk)).toContain("<?xml ");

	const cdataQuoteSmuggle =
		'<svg><text><![CDATA[ <a title=" ]]></text><image href="https://evil.example/cdata.png"/><text><![CDATA[ "> ]]></text></svg>';
	await expect(inlineSafeSvgImages(ctx, deck, svgPath, cdataQuoteSmuggle)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	const dtdInline = '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg><text>&xxe;</text></svg>';
	await expect(inlineSafeSvgImages(ctx, deck, svgPath, dtdInline)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});

it("blocks CDATA </style> breakout, CSS directives/functions, and external FuncIRI attrs", async ({
	onTestFinished,
}) => {
	const { ctx, deck, svgPath } = await makeDeckFixture(onTestFinished);
	const unsafeStylePayloads = [
		"<svg><style><![CDATA[/*</style>*/.a{background:url(https://evil.example/breakout.png)}]]></style></svg>",
		"<svg><style><![CDATA[.a{background:u]]><![CDATA[rl(https://evil.example/split.png)}]]></style></svg>",
		"<svg><style>.a{background:u\\\nrl(https://evil.example/cont.png)}</style></svg>",
		'<svg><style>.a{background:image-set("https://evil.example/set.png" 1x)}</style></svg>',
		'<svg><style>.a{background:-webkit-image-set("https://evil.example/wset.png" 1x)}</style></svg>',
		"<svg><style>.a{width:expression(alert(1))}</style></svg>",
		"<svg><style>.a{behavior:url(#x)}</style></svg>",
		"<svg><style>.a{-moz-binding:url(#x)}</style></svg>",
		"<svg><style>.a{background:URL(https://evil.example/upper.png)}</style ></svg>",
		'<svg><rect fill="url(https://evil.example/grad.svg#g)"/></svg>',
		'<svg><g filter="url(https://evil.example/filter.svg#f)"/></svg>',
	];
	for (const payload of unsafeStylePayloads) {
		expect(sanitizeSvgForThumbnail(payload)).toBeNull();
		await expect(inlineSafeSvgImages(ctx, deck, svgPath, payload)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	}

	// Self-closing <style/> and local FuncIRI references must stay accepted.
	const selfClosingStyle =
		"<svg><style/><rect fill='url(#grad1)'/><text>url(https://docs.example)</text></svg>";
	expect(await inlineSafeSvgImages(ctx, deck, svgPath, selfClosingStyle)).toContain("url(#grad1)");
	expect(sanitizeSvgForThumbnail(selfClosingStyle)).toContain("url(#grad1)");
});

it("blocks XML PI breakout/splitting inside <style> and fails closed on unclosed or >16KiB tags", async ({
	onTestFinished,
}) => {
	const { ctx, deck, svgPath } = await makeDeckFixture(onTestFinished);
	const piStylePayloads = [
		"<svg><style><?pi </style> ?>.a{background:url(https://evil.example/a.png)}</style></svg>",
		"<svg><style>.a{background:u<?pi ?>rl(https://evil.example/a.png)}</style></svg>",
		"<svg><style><?pi unclosed .a{fill:#000}</style></svg>",
	];
	for (const payload of piStylePayloads) {
		expect(sanitizeSvgForThumbnail(payload)).toBeNull();
		await expect(inlineSafeSvgImages(ctx, deck, svgPath, payload)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	}

	const oversizedTag = `<svg><rect data-pad="${"a".repeat(17 * 1024)}"/><image href="https://evil.example/over.png"/></svg>`;
	expect(sanitizeSvgForThumbnail(oversizedTag)).toBeNull();
	await expect(inlineSafeSvgImages(ctx, deck, svgPath, oversizedTag)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	for (const unclosedTag of [
		'<svg><rect data-x="1"<image href="https://evil.example/unclosed.png"/>',
		'<svg><image href="https://evil.example/eof.png"',
	]) {
		expect(sanitizeSvgForThumbnail(unclosedTag)).toBeNull();
		await expect(inlineSafeSvgImages(ctx, deck, svgPath, unclosedTag)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	}
});
