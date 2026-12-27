import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { DroneEvent, NshHostContext } from "../types";
import { createSlidesHandlers } from "./slides";
import {
	createSlideThumbnailCache,
	extractSvgTitle,
	MAX_SVG_THUMB_BYTES,
	scanDeckArtifacts,
} from "./slides-deck-scanner";
import { createSlidesWatcher } from "./slides-watcher";

const VALID_PPTX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("pptx-payload")]);

async function makeFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-exports-")));
	const agentDir = resolve(root, "agent");
	const projectCwd = resolve(root, "lab-project");
	const standaloneRoot = resolve(root, "standalone-slides");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectCwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const openCalls: Array<{ file: string; args: readonly string[] }> = [];
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				createSession: vi.fn(async ({ cwd }: { cwd: string }) => ({ sessionId: "s-1", cwd })),
				setSessionName: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			projectTrust: {
				read: () => ({ trusted: true, fingerprint: "fp" }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
		},
		agentDir,
		defaultCwd: projectCwd,
		workspaceRoots: new Set([projectCwd]),
		emitEvent: (ev) => events.push(ev),
	};
	const handlers = createSlidesHandlers(ctx, {
		store: { standaloneRoot },
		watcher: { debounceMs: 15 },
		platform: "darwin",
		openExec: async (file, args) => {
			openCalls.push({ file, args });
		},
	});
	const call = async (method: string, arg?: unknown) => {
		const fn = handlers[method];
		if (!fn) throw new Error(`Missing handler: ${method}`);
		return fn(arg);
	};
	const { deck } = (await call("slides.createDeck", {
		title: "Group Meeting",
		bindingMode: "standalone",
	})) as { deck: { id: string; deckDir: string; workspaceCwd: string; bindingMode: "standalone" } };
	return { root, ctx, deck, call, events, openCalls };
}

it("P1-1: scans root and exports/*.pptx sorted by mtimeMs desc, skips hidden/symlinks, and openPptx allows exports subpath", async ({
	onTestFinished,
}) => {
	const { root, deck, call, openCalls } = await makeFixture(onTestFinished);
	const exportsDir = join(deck.deckDir, "exports");
	await mkdir(exportsDir, { recursive: true });
	const rootOld = join(deck.deckDir, "legacy.pptx");
	const expMid = join(exportsDir, "v1.pptx");
	const expNew = join(exportsDir, "final.pptx");
	await writeFile(rootOld, VALID_PPTX);
	await writeFile(expMid, VALID_PPTX);
	await writeFile(expNew, VALID_PPTX);
	await writeFile(join(exportsDir, ".hidden.pptx"), VALID_PPTX);
	await utimes(rootOld, 1_700_000_100, 1_700_000_100);
	await utimes(expMid, 1_700_000_200, 1_700_000_200);
	await utimes(expNew, 1_700_000_300, 1_700_000_300);

	if (process.platform !== "win32") {
		const outside = join(root, "outside.pptx");
		await writeFile(outside, VALID_PPTX);
		await symlink(outside, join(exportsDir, "linked.pptx"));
	}

	const snap = await scanDeckArtifacts(deck as never, 1);
	expect(snap.pptxFiles.map((f) => f.relativePath)).toEqual([
		"exports/final.pptx",
		"exports/v1.pptx",
		"legacy.pptx",
	]);

	// Default openPptx picks newest (exports/final.pptx), explicit relativePath also works
	await call("slides.openPptx", { deckId: deck.id });
	await call("slides.openPptx", { deckId: deck.id, relativePath: "exports/v1.pptx", revealOnly: true });
	expect(openCalls).toEqual([
		{ file: "/usr/bin/open", args: [resolve(deck.deckDir, "exports/final.pptx")] },
		{ file: "/usr/bin/open", args: ["-R", resolve(deck.deckDir, "exports/v1.pptx")] },
	]);

	// Traversal & symlink rejected
	await expect(
		call("slides.openPptx", { deckId: deck.id, relativePath: "exports/../../outside.pptx" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
	if (process.platform !== "win32") {
		await expect(
			call("slides.openPptx", { deckId: deck.id, relativePath: "exports/linked.pptx" }),
		).rejects.toMatchObject({ code: "INVALID_PATH" });
	}
});

it("P1-1: slides-watcher dynamically attaches exports/ and emits pptx update event", async ({
	onTestFinished,
}) => {
	const { deck } = await makeFixture(onTestFinished);
	const events: DroneEvent[] = [];
	const watchedDirs = new Map<string, (ev: string, fn: string) => void>();
	const mockWatch = vi.fn((dir: string, cb: (ev: string, fn: string) => void) => {
		watchedDirs.set(resolve(dir), cb);
		return { on: vi.fn(), close: vi.fn(), unref: vi.fn() };
	});
	const watcher = createSlidesWatcher({
		emitEvent: (ev) => events.push(ev),
		debounceMs: 15,
		watchFn: mockWatch as never,
	});
	watcher.watchDeck(deck.id, deck.deckDir);
	expect(watchedDirs.has(resolve(deck.deckDir, "exports"))).toBe(false);

	await mkdir(join(deck.deckDir, "exports"), { recursive: true });
	watchedDirs.get(resolve(deck.deckDir))?.("rename", "exports");
	expect(watchedDirs.has(resolve(deck.deckDir, "exports"))).toBe(true);

	watchedDirs.get(resolve(deck.deckDir, "exports"))?.("change", "deck.pptx");
	await vi.waitFor(
		() => {
			expect(
				events.some((e) => e.type === "slide_deck_updated" && e.deckId === deck.id && e.reason === "pptx"),
			).toBe(true);
		},
		{ timeout: 2_000 },
	);
	watcher.stop();
});

it("P2-2: readThumbnail falls back to sanitized SVG data URL with LRU caching and rejects oversized/symlink SVGs", async ({
	onTestFinished,
}) => {
	const { root, ctx, deck } = await makeFixture(onTestFinished);
	const svgDir = join(deck.deckDir, "svg_final");
	await mkdir(svgDir, { recursive: true });
	const cleanSvg =
		'<svg/onload="alert(1)" xmlns="http://www.w3.org/2000/svg"><rect x="0"onclick="alert(2)"/><text>组会快速模板</text></svg>';
	await writeFile(join(svgDir, "01_cover.svg"), cleanSvg, "utf8");
	const hugeSvg = `<svg><text>Big</text><!--${"x".repeat(MAX_SVG_THUMB_BYTES + 128)}--></svg>`;
	await writeFile(join(svgDir, "02_huge.svg"), hugeSvg, "utf8");

	if (process.platform !== "win32") {
		const extSvg = join(root, "secret.svg");
		await writeFile(extSvg, "<svg><text>Secret</text></svg>", "utf8");
		await symlink(extSvg, join(svgDir, "03_sym.svg"));
	}

	const cache = createSlideThumbnailCache(8, 8 * 1024 * 1024);
	const first = await cache.readThumbnail(ctx, deck as never, 1, 1);
	expect(first.fallbackTitle).toBe("组会快速模板");
	expect(first.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/u);
	const decoded = Buffer.from(String(first.dataUrl).split(",")[1] ?? "", "base64").toString("utf8");
	expect(decoded).toContain("组会快速模板");
	expect(decoded).not.toContain("onload=");
	expect(decoded).not.toContain("onclick=");
	expect(cache.size().entries).toBe(1);

	// Second read hits LRU cache without growing entry count
	const second = await cache.readThumbnail(ctx, deck as never, 1, 1);
	expect(second.dataUrl).toBe(first.dataUrl);
	expect(cache.size().entries).toBe(1);

	// Oversized SVG (> 2 MiB) returns null safely
	const huge = await cache.readThumbnail(ctx, deck as never, 2, 1);
	expect(huge.dataUrl).toBeNull();

	// Symlinked SVG is never exposed in slides snapshot or thumbnails
	if (process.platform !== "win32") {
		await expect(cache.readThumbnail(ctx, deck as never, 3, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
	}
});

it("P2-4a: extractSvgTitle skips pure page-counter labels and extracts meaningful title", () => {
	const coverSvg = `<svg><text x="1200" y="40">01 / 02</text><text x="80" y="180">组会快速模板</text></svg>`;
	expect(extractSvgTitle(coverSvg, "01_cover")).toBe("组会快速模板");

	const multiCounters = [
		"<svg>",
		"<text>01</text>",
		"<text>1/6</text>",
		"<text>Slide 1</text>",
		"<text>第 1 页</text>",
		"<text>01 · 06</text>",
		"<text>Experimental Design</text>",
		"</svg>",
	].join("");
	expect(extractSvgTitle(multiCounters, "01_slide")).toBe("Experimental Design");

	const onlyCounters = "<svg><text>01 / 02</text><text>Slide 1 of 2</text></svg>";
	expect(extractSvgTitle(onlyCounters, "01_cover")).toBe("01_cover");
});

it("P1/P2/P3-5: rejects symlinked exports dir, dangerous SVG payloads, oversized tags, and invalid UTF-8", async ({
	onTestFinished,
}) => {
	const { root, ctx, deck } = await makeFixture(onTestFinished);
	if (process.platform !== "win32") {
		const extExports = join(root, "outside-exports");
		await mkdir(extExports, { recursive: true });
		await writeFile(join(extExports, "leak.pptx"), VALID_PPTX);
		await symlink(extExports, join(deck.deckDir, "exports"));
		const snap = await scanDeckArtifacts(deck as never, 1);
		expect(snap.pptxFiles).toEqual([]);
	}

	const svgDir = join(deck.deckDir, "svg_output");
	await mkdir(svgDir, { recursive: true });
	const payloads: Array<[string, string | Buffer]> = [
		["01_ns_script.svg", "<svg><svg:script>alert(1)</svg:script></svg>"],
		["02_foreign.svg", "<svg><foreignObject><iframe src='x'/></foreignObject></svg>"],
		["03_smil.svg", '<svg><set attributeName="href" to="javascript:alert(1)"/></svg>'],
		["04_xhrf.svg", '<svg xmlns:x="http://www.w3.org/1999/xlink"><a x:href="javascript:alert(1)"/></svg>'],
		["05_long_tag.svg", `<svg><rect data-x="${"a".repeat(17_000)}"/></svg>`],
		[
			"06_bad_utf8.svg",
			Buffer.from([0x3c, 0x73, 0x76, 0x67, 0x3e, 0xff, 0xfe, 0x3c, 0x2f, 0x73, 0x76, 0x67, 0x3e]),
		],
		["07_non_svg.svg", "<html><body>not svg</body></html>"],
		["08_unicode_script.svg", '<svg><text>\u0130\u0130</text><script data-x="/>">alert(1)</script ></svg>'],
	];
	for (const [name, content] of payloads) await writeFile(join(svgDir, name), content);

	const cache = createSlideThumbnailCache(16, 8 * 1024 * 1024);
	for (let i = 1; i <= payloads.length; i++) {
		const res = await cache.readThumbnail(ctx, deck as never, i, 1);
		expect(res.dataUrl, `payload #${i} (${payloads[i - 1]?.[0]}) must fail closed`).toBeNull();
	}
});
